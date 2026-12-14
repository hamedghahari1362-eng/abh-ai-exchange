import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PROFILE_ERROR_CODES,
  ProfileError,
  normalizeOrganizationFields,
  organizationIndustryCatalog,
} from './organization-profile.mjs';

function expectCode(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ProfileError, `expected a ProfileError, got: ${error}`);
    assert.equal(error.code, code, `expected ${code}, got ${error.code} (${error.message})`);
    return error;
  }
  assert.fail(`expected the call to throw ${code}, but it returned normally`);
}

const VALID = Object.freeze({ name: 'Acme Synthetic Ltd', industryId: 'consulting' });

test('the industry catalog is stable, bilingual and complete', () => {
  const catalog = organizationIndustryCatalog();
  assert.equal(catalog.length, 12);
  assert.deepEqual(catalog.map((e) => e.id), [
    'consulting', 'manufacturing', 'commerce', 'technology', 'finance', 'education',
    'health', 'logistics', 'construction', 'energy', 'hospitality', 'other',
  ]);
  for (const entry of catalog) {
    assert.ok(entry.labels.en.length > 0);
    assert.match(entry.labels.fa, /[\u0600-\u06FF]/, `the Persian label for ${entry.id} must be Persian`);
  }
});

test('the catalog cannot be mutated by a caller', () => {
  const catalog = organizationIndustryCatalog();
  assert.ok(Object.isFrozen(catalog));
  assert.ok(Object.isFrozen(catalog[0]));
  assert.throws(() => {
    'use strict';
    catalog[0].id = 'tampered';
  }, TypeError);
  assert.throws(() => {
    'use strict';
    catalog.push({ id: 'injected' });
  }, TypeError);
  assert.equal(organizationIndustryCatalog().length, 12);
});

test('a valid profile normalizes, preserving Unicode and trimming only edges', () => {
  const result = normalizeOrganizationFields({
    name: '  شرکت نمونه  ',
    industryId: 'technology',
    website: 'https://example.test/path?q=1',
    contactEmail: ' ops@example.test ',
    contactPhone: ' +44 20 7946 0000 ',
    description: '  A synthetic description with émojis 🙂 and Persian متن.  ',
  });
  assert.equal(result.name, 'شرکت نمونه');
  assert.equal(result.industryId, 'technology');
  assert.equal(result.website, 'https://example.test/path?q=1');
  assert.equal(result.contactEmail, 'ops@example.test');
  assert.equal(result.contactPhone, '+44 20 7946 0000');
  assert.equal(result.description, 'A synthetic description with émojis 🙂 and Persian متن.');
});

test('absent optional fields become null, never empty strings', () => {
  assert.deepEqual(normalizeOrganizationFields({ ...VALID }), {
    name: 'Acme Synthetic Ltd',
    industryId: 'consulting',
    website: null,
    contactEmail: null,
    contactPhone: null,
    description: null,
  });
  const blank = normalizeOrganizationFields({
    ...VALID, website: '   ', contactEmail: '', description: '\t\n ',
  });
  assert.equal(blank.website, null);
  assert.equal(blank.contactEmail, null);
  assert.equal(blank.description, null);
});

test('normalization is idempotent and does not mutate its input', () => {
  const input = { name: ' Acme ', industryId: ' finance ', website: 'https://example.test' };
  const frozen = Object.freeze({ ...input });
  const once = normalizeOrganizationFields(frozen);
  const twice = normalizeOrganizationFields(once);
  assert.deepEqual(twice, once);
  assert.equal(input.name, ' Acme ', 'the caller object must not be modified');
});

test('missing, malformed and out-of-bounds fields are refused', () => {
  const cases = [
    [{ industryId: 'consulting' }, PROFILE_ERROR_CODES.INVALID_ARGUMENT],
    [{ name: '', industryId: 'consulting' }, PROFILE_ERROR_CODES.OUT_OF_BOUNDS],
    [{ name: '   ', industryId: 'consulting' }, PROFILE_ERROR_CODES.OUT_OF_BOUNDS],
    [{ name: 'x'.repeat(201), industryId: 'consulting' }, PROFILE_ERROR_CODES.OUT_OF_BOUNDS],
    [{ name: 42, industryId: 'consulting' }, PROFILE_ERROR_CODES.INVALID_ARGUMENT],
    [{ name: 'Acme' }, PROFILE_ERROR_CODES.INVALID_ARGUMENT],
    [{ name: 'Acme', industryId: 'NOT_AN_INDUSTRY' }, PROFILE_ERROR_CODES.UNKNOWN_INDUSTRY],
    [{ name: 'Acme', industryId: 'Consulting' }, PROFILE_ERROR_CODES.UNKNOWN_INDUSTRY],
    [{ name: 'Acme', industryId: '' }, PROFILE_ERROR_CODES.UNKNOWN_INDUSTRY],
    [{ name: 'Acme', industryId: 7 }, PROFILE_ERROR_CODES.INVALID_ARGUMENT],
    [{ ...VALID, description: 'x'.repeat(2001) }, PROFILE_ERROR_CODES.OUT_OF_BOUNDS],
  ];
  for (const [input, code] of cases) {
    expectCode(() => normalizeOrganizationFields(input), code);
  }
});

test('the input object itself must be a plain object', () => {
  for (const input of [null, undefined, 'x', 42, [], new Map()]) {
    expectCode(() => normalizeOrganizationFields(input), PROFILE_ERROR_CODES.INVALID_ARGUMENT);
  }
  class Profile {
    constructor() {
      this.name = 'Acme';
      this.industryId = 'consulting';
    }
  }
  expectCode(() => normalizeOrganizationFields(new Profile()), PROFILE_ERROR_CODES.INVALID_ARGUMENT);
});

test('unknown and prototype-like fields are refused by name, not ignored', () => {
  const hostile = [
    { __proto__: { injected: true } },
    { constructor: 'x' },
    { toString: 'x' },
    { hasOwnProperty: true },
  ];
  for (const extra of hostile) {
    const input = Object.assign(Object.create(null), VALID, extra);
    expectCode(() => normalizeOrganizationFields(input), PROFILE_ERROR_CODES.UNKNOWN_FIELD);
  }
  const error = expectCode(
    () => normalizeOrganizationFields({ ...VALID, vatNumber: 'GB123' }),
    PROFILE_ERROR_CODES.UNKNOWN_FIELD,
  );
  assert.equal(error.field, 'vatNumber', 'the error must name the offending field');
});

test('website accepts only absolute http and https URLs', () => {
  for (const website of [
    'https://example.test', 'http://example.test/', 'https://example.test:8443/a/b?c=d#e',
  ]) {
    const result = normalizeOrganizationFields({ ...VALID, website });
    assert.equal(result.website, new URL(website).href, 'the canonical form is stored');
  }

  for (const website of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'ftp://example.test',
    '//example.test/path',
    '/relative/path',
    'example.test',
    'https://user:secret@example.test/',
    'https://',
    ' https://exa mple.test ',
  ]) {
    expectCode(() => normalizeOrganizationFields({ ...VALID, website }), PROFILE_ERROR_CODES.INVALID_URL);
  }

  // An embedded control character is refused earlier, by field.
  for (const website of ['https://example.test/\u0000', 'https://exa\u001Bmple.test']) {
    const error = expectCode(
      () => normalizeOrganizationFields({ ...VALID, website }),
      PROFILE_ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.equal(error.field, 'website');
  }
});

test('email validation accepts practical addresses and rejects malformed ones', () => {
  for (const contactEmail of [
    'a@example.test', 'first.last+tag@sub.example.co.uk', 'user@xn--80ak6aa92e.test',
  ]) {
    assert.equal(
      normalizeOrganizationFields({ ...VALID, contactEmail }).contactEmail,
      contactEmail,
    );
  }

  for (const contactEmail of [
    'no-at-sign',
    '@example.test',
    'user@',
    'user@example',
    'two words@example.test',
    'user@example..test',
    'user@@example.test',
    'user@.example.test',
    'user@example.test.',
  ]) {
    expectCode(
      () => normalizeOrganizationFields({ ...VALID, contactEmail }),
      PROFILE_ERROR_CODES.INVALID_EMAIL,
    );
  }

  // An over-long address is out of bounds before it is ever pattern-matched.
  expectCode(
    () => normalizeOrganizationFields({ ...VALID, contactEmail: `${'a'.repeat(321)}@example.test` }),
    PROFILE_ERROR_CODES.OUT_OF_BOUNDS,
  );
});

test('phone validation accepts separators and rejects letters or injections', () => {
  for (const contactPhone of ['+44 20 7946 0000', '(020) 7946-0000', '09121234567']) {
    assert.equal(
      normalizeOrganizationFields({ ...VALID, contactPhone }).contactPhone,
      contactPhone,
    );
  }
  for (const contactPhone of [
    'call me', '+44 20 7946 0000 ext 12', '<script>', '12345+', '--', 'tel:+4412345',
  ]) {
    expectCode(
      () => normalizeOrganizationFields({ ...VALID, contactPhone }),
      PROFILE_ERROR_CODES.INVALID_PHONE,
    );
  }
});

test('control characters and lone surrogates are rejected, not stripped', () => {
  for (const name of ['Acme\u0000Ltd', 'Acme\u001BLtd', 'Acme\u007FLtd', 'Acme\uD800Ltd']) {
    expectCode(
      () => normalizeOrganizationFields({ name, industryId: 'consulting' }),
      PROFILE_ERROR_CODES.INVALID_ARGUMENT,
    );
  }
  assert.equal(
    normalizeOrganizationFields({ name: 'Acme Ltd', industryId: 'consulting' }).name,
    'Acme Ltd',
  );
});

test('names differing only in Unicode form remain distinguishable', () => {
  const composed = normalizeOrganizationFields({ name: 'Caf\u00E9', industryId: 'health' });
  const decomposed = normalizeOrganizationFields({ name: 'Cafe\u0301', industryId: 'health' });
  assert.notEqual(composed.name, decomposed.name);
  assert.equal(composed.name.normalize('NFC'), decomposed.name.normalize('NFC'));
});
