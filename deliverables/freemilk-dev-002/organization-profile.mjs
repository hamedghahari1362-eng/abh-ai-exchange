/**
 * FREEMILK-DEV-002 (part D) — organization profile validation and industry catalog.
 *
 * A pure, stateless helper. It owns no database, no credentials and no session.
 * The host validates with this module and then merges the result into its own
 * existing versioned company/customer profile record. Nothing here writes,
 * reads, fetches or stores anything.
 *
 * Normalization policy (read before use):
 *   - Surrounding whitespace is trimmed from every string field.
 *   - Unicode is otherwise PRESERVED, never folded, transliterated or re-encoded.
 *     Persian and Arabic text keeps its own code points; combining marks are
 *     left alone; emoji survive. Do not rely on this module to normalize
 *     equivalent-but-different spellings.
 *   - Absent optional fields are returned as `null`, never as empty strings, so
 *     the host can distinguish "not provided" from "provided and empty".
 *   - Interior control characters and lone surrogates are REJECTED, not stripped.
 *     Silent stripping would let two different inputs normalize to the same
 *     stored value without anyone noticing.
 *
 * Everything here is synchronous. All errors are ProfileError with a stable
 * `code`; branch on the code, never on the message.
 */

/** Bounds. Every field is bounded before any allocation proportional to it. */
const LIMITS = Object.freeze({
  nameMin: 1,
  nameMax: 200,
  websiteMax: 2048,
  emailMin: 3,
  emailMax: 320,
  phoneMin: 3,
  phoneMax: 32,
  descriptionMax: 2000,
});

/** Stable industry identifiers, in catalog order. */
const INDUSTRY_IDS = Object.freeze([
  'consulting',
  'manufacturing',
  'commerce',
  'technology',
  'finance',
  'education',
  'health',
  'logistics',
  'construction',
  'energy',
  'hospitality',
  'other',
]);

/** English and Persian labels for each industry. */
const INDUSTRY_LABELS = Object.freeze({
  consulting: Object.freeze({ en: 'Consulting and professional services', fa: 'مشاوره و خدمات حرفه‌ای' }),
  manufacturing: Object.freeze({ en: 'Manufacturing', fa: 'تولید و ساخت' }),
  commerce: Object.freeze({ en: 'Commerce and retail', fa: 'بازرگانی و خرده‌فروشی' }),
  technology: Object.freeze({ en: 'Technology and software', fa: 'فناوری و نرم‌افزار' }),
  finance: Object.freeze({ en: 'Finance and banking', fa: 'مالی و بانکی' }),
  education: Object.freeze({ en: 'Education', fa: 'آموزش' }),
  health: Object.freeze({ en: 'Health and medical', fa: 'بهداشت و درمان' }),
  logistics: Object.freeze({ en: 'Transport and logistics', fa: 'حمل و نقل و لجستیک' }),
  construction: Object.freeze({ en: 'Construction and civil engineering', fa: 'ساخت و ساز و عمران' }),
  energy: Object.freeze({ en: 'Energy and utilities', fa: 'انرژی و خدمات شهری' }),
  hospitality: Object.freeze({ en: 'Hospitality and tourism', fa: 'گردشگری و مهمانداری' }),
  other: Object.freeze({ en: 'Other', fa: 'سایر' }),
});

/** Stable error codes. */
export const PROFILE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'E_INVALID_ARGUMENT',
  UNKNOWN_FIELD: 'E_UNKNOWN_FIELD',
  UNKNOWN_INDUSTRY: 'E_UNKNOWN_INDUSTRY',
  INVALID_URL: 'E_INVALID_URL',
  INVALID_EMAIL: 'E_INVALID_EMAIL',
  INVALID_PHONE: 'E_INVALID_PHONE',
  OUT_OF_BOUNDS: 'E_OUT_OF_BOUNDS',
});

/** The only error type this module throws. */
export class ProfileError extends Error {
  /**
   * @param {string} code one of PROFILE_ERROR_CODES
   * @param {string} message human-readable detail
   * @param {{field?: string}} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ProfileError';
    this.code = code;
    this.field = options.field ?? null;
  }
}

function fail(code, message, field) {
  throw new ProfileError(code, message, field === undefined ? {} : { field });
}

/* ------------------------------------------------------------- primitives */

/** A high surrogate with no low partner, or a low surrogate with no high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** C0 and C1 control characters, plus DEL. */
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/;

/** Fields this module will read. Anything else is rejected by name. */
const ALLOWED_FIELDS = Object.freeze([
  'name',
  'industryId',
  'website',
  'contactEmail',
  'contactPhone',
  'description',
]);

function assertPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, 'input must be a plain object');
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, 'input must be a plain object');
  }
  return value;
}

/**
 * Reject keys this module does not own.
 *
 * `Object.keys` lists only own enumerable string keys, so a hostile prototype
 * or a `__proto__` assignment cannot smuggle a field in: it would either be an
 * own key (and be rejected below) or not be enumerable at all.
 */
function assertKnownFields(input) {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.includes(key)) {
      fail(
        PROFILE_ERROR_CODES.UNKNOWN_FIELD,
        `unknown field: ${String(key).slice(0, 64)}`,
        String(key).slice(0, 64),
      );
    }
  }
}

/**
 * Validate a required human-readable string and return it trimmed.
 *
 * Rejects non-strings, wrong code units and control characters rather than
 * cleaning them, so that what the host stores is exactly what was submitted
 * apart from surrounding whitespace.
 */
function requiredText(value, field, minLength, maxLength) {
  if (typeof value !== 'string') {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be a string`, field);
  }
  if (LONE_SURROGATE.test(value)) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be well-formed UTF-16`, field);
  }
  if (CONTROL_CHARACTER.test(value)) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must not contain control characters`, field);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength) {
    fail(PROFILE_ERROR_CODES.OUT_OF_BOUNDS, `${field} must not be empty`, field);
  }
  if (trimmed.length > maxLength) {
    fail(PROFILE_ERROR_CODES.OUT_OF_BOUNDS, `${field} must be at most ${maxLength} characters`, field);
  }
  return trimmed;
}

/** Validate an optional string field. Absent, null or blank becomes null. */
function optionalText(value, field, minLength, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be a string`, field);
  }
  if (LONE_SURROGATE.test(value)) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be well-formed UTF-16`, field);
  }
  if (CONTROL_CHARACTER.test(value)) {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, `${field} must not contain control characters`, field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length < minLength) {
    fail(PROFILE_ERROR_CODES.OUT_OF_BOUNDS, `${field} is too short`, field);
  }
  if (trimmed.length > maxLength) {
    fail(PROFILE_ERROR_CODES.OUT_OF_BOUNDS, `${field} must be at most ${maxLength} characters`, field);
  }
  return trimmed;
}

/* ---------------------------------------------------------------- catalog */

/**
 * The industry catalog: stable IDs with Persian and English labels.
 *
 * Returns a frozen array of frozen objects, so a caller cannot mutate the
 * catalog and change what every later validation accepts.
 *
 * @returns {ReadonlyArray<{id: string, labels: {en: string, fa: string}}>}
 */
export function organizationIndustryCatalog() {
  return Object.freeze(
    INDUSTRY_IDS.map((id) =>
      Object.freeze({
        id,
        labels: INDUSTRY_LABELS[id],
      }),
    ),
  );
}

/** True when `id` is a catalogued industry. Own-property check, not `in`. */
function isKnownIndustry(id) {
  return typeof id === 'string' && INDUSTRY_IDS.includes(id);
}

/* ----------------------------------------------------------------- fields */

/**
 * Validate a website URL without fetching it.
 *
 * Accepted: absolute http or https, a non-empty host, no embedded credentials,
 * no control characters. Everything else is rejected, including every
 * executable scheme (`javascript:`, `data:`, `file:`, `vbscript:`), relative
 * references and protocol-relative forms.
 */
function validateWebsite(value) {
  const raw = optionalText(value, 'website', 1, LIMITS.websiteMax);
  if (raw === null) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    fail(PROFILE_ERROR_CODES.INVALID_URL, 'website must be an absolute URL', 'website');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(PROFILE_ERROR_CODES.INVALID_URL, 'website must use http or https', 'website');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    fail(PROFILE_ERROR_CODES.INVALID_URL, 'website must not contain credentials', 'website');
  }
  if (parsed.hostname === '') {
    fail(PROFILE_ERROR_CODES.INVALID_URL, 'website must contain a host', 'website');
  }

  // Store the canonical serialization rather than the raw input, so the host
  // records exactly one spelling of the same address.
  return parsed.href;
}

/** A deliberately strict but practical email check. Never fetches, never sends. */
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@.]{2,63}$/;

function validateEmail(value) {
  const raw = optionalText(value, 'contactEmail', LIMITS.emailMin, LIMITS.emailMax);
  if (raw === null) return null;
  if (!EMAIL_PATTERN.test(raw)) {
    fail(PROFILE_ERROR_CODES.INVALID_EMAIL, 'contactEmail is not a valid address', 'contactEmail');
  }
  return raw;
}

/** Telephone numbers: digits and the usual separators only. No extensions syntax. */
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-().]{1,30}$/;

function validatePhone(value) {
  const raw = optionalText(value, 'contactPhone', LIMITS.phoneMin, LIMITS.phoneMax);
  if (raw === null) return null;
  if (!PHONE_PATTERN.test(raw)) {
    fail(PROFILE_ERROR_CODES.INVALID_PHONE, 'contactPhone is not a valid number', 'contactPhone');
  }
  return raw;
}

/**
 * Validate and normalize organization profile fields for the host to merge.
 *
 * @param {object} input
 * @param {string} input.name required, 1-200 characters, trimmed
 * @param {string} input.industryId required, one of organizationIndustryCatalog()
 * @param {string} [input.website] absolute http/https URL
 * @param {string} [input.contactEmail]
 * @param {string} [input.contactPhone]
 * @param {string} [input.description] up to 2000 characters
 * @returns {{name: string, industryId: string, website: string|null,
 *            contactEmail: string|null, contactPhone: string|null,
 *            description: string|null}}
 * @throws {ProfileError}
 */
export function normalizeOrganizationFields(input) {
  assertPlainObject(input);
  assertKnownFields(input);

  const name = requiredText(input.name, 'name', LIMITS.nameMin, LIMITS.nameMax);

  if (typeof input.industryId !== 'string') {
    fail(PROFILE_ERROR_CODES.INVALID_ARGUMENT, 'industryId must be a string', 'industryId');
  }
  const industryId = input.industryId.trim();
  if (!isKnownIndustry(industryId)) {
    fail(
      PROFILE_ERROR_CODES.UNKNOWN_INDUSTRY,
      `industryId must be one of ${INDUSTRY_IDS.join(', ')}`,
      'industryId',
    );
  }

  return {
    name,
    industryId,
    website: validateWebsite(input.website),
    contactEmail: validateEmail(input.contactEmail),
    contactPhone: validatePhone(input.contactPhone),
    description: optionalText(input.description, 'description', 1, LIMITS.descriptionMax),
  };
}

export default normalizeOrganizationFields;
