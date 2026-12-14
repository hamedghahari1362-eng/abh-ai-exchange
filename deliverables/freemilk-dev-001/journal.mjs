/**
 * FREEMILK-DEV-001 — durable, review-gated handoff journal.
 *
 * A single-tenant, append-only-by-API journal for synthetic work items that must
 * pass through an explicit human review gate before they are considered
 * accepted. There are no external side effects: nothing is sent, executed,
 * scheduled or dispatched. The journal only records state.
 *
 * Design in one paragraph: every item lives in one SQLite row guarded by a
 * durable integer `version`. Every state change is a compare-and-set UPDATE
 * (`WHERE id = ? AND tenant_id = ? AND version = ? AND state = ?`) executed
 * inside `BEGIN IMMEDIATE`, so two connections or two processes cannot both
 * win the same transition. Each successful change also appends a row to an
 * audit table in the same transaction, so state and history can never disagree.
 *
 * Trust model (read this before deploying):
 *   - `dbPath`, `tenantId` and `clock` are trusted host configuration. They must
 *     never be derived from an untrusted event.
 *   - This module performs NO authentication or authorization. The host must
 *     authenticate the caller and confirm the caller is allowed to act as the
 *     `actor` it passes in, and that the caller may act for this tenant, BEFORE
 *     calling any method. `actor` strings here are labels, not credentials.
 *   - `body` and `draft` are untrusted evidence. They are stored verbatim and
 *     returned verbatim. They are never interpreted, evaluated or executed.
 *   - The audit trail is append-only through this API. That is not a
 *     cryptographic guarantee against someone with direct database access.
 *
 * Runtime assumptions:
 *   - Node.js >= 22.5 for `node:sqlite`; developed against Node.js 24 ESM.
 *   - `node:sqlite` is marked experimental by Node; it may emit an
 *     ExperimentalWarning on stderr and its API may change between majors.
 *   - Single SQLite file plus its standard `-wal`/`-shm` sidecars. No other
 *     filesystem access is performed.
 *
 * All public methods are synchronous. Error handling is by thrown
 * {@link JournalError} with a stable `code`; see {@link ERROR_CODES}.
 */

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** Schema version this module reads and writes. Unknown versions are rejected. */
export const SCHEMA_VERSION = 1;

/** Finite set of accepted `kind` values. Anything else is rejected. */
export const KINDS = Object.freeze(['note', 'task', 'proposal', 'report']);

/** Every state an item can be in. */
export const STATES = Object.freeze({
  READY: 'READY',
  CLAIMED: 'CLAIMED',
  REVIEW_REQUIRED: 'REVIEW_REQUIRED',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
});

/** States from which no further transition is possible. */
export const TERMINAL_STATES = Object.freeze([STATES.ACCEPTED, STATES.REJECTED]);

/** Review decisions and the terminal state each one produces. */
export const DECISIONS = Object.freeze({
  ACCEPT: STATES.ACCEPTED,
  REJECT: STATES.REJECTED,
});

/** Stable, machine-readable error codes. Safe to branch on. */
export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'E_INVALID_ARGUMENT',
  NOT_FOUND: 'E_NOT_FOUND',
  CONFLICT: 'E_CONFLICT',
  STALE_VERSION: 'E_STALE_VERSION',
  INVALID_STATE: 'E_INVALID_STATE',
  WRONG_ACTOR: 'E_WRONG_ACTOR',
  DRAFT_HASH_MISMATCH: 'E_DRAFT_HASH_MISMATCH',
  SELF_REVIEW: 'E_SELF_REVIEW',
  TERMINAL: 'E_TERMINAL',
  SCHEMA_VERSION: 'E_SCHEMA_VERSION',
  BUSY: 'E_BUSY',
  DATABASE: 'E_DATABASE',
  CLOSED: 'E_CLOSED',
});

/* ------------------------------------------------------------------ bounds */

const IDENTIFIER_MAX_CHARS = 128;
const TEXT_MAX_BYTES = 64 * 1024;
const DRAFT_MAX_DEPTH = 32;
const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;
const HISTORY_DEFAULT_LIMIT = 100;
const HISTORY_MAX_LIMIT = 200;
const BUSY_TIMEOUT_MS = 5000;

/** A high surrogate not followed by a low one, or a low one not preceded by a high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/;

/* ------------------------------------------------------------------ errors */

/**
 * The only error type this module throws.
 *
 * `code` is stable across versions; `retriable` says whether the caller may
 * simply try the same call again (currently only `E_BUSY`).
 */
export class JournalError extends Error {
  /**
   * @param {string} code one of {@link ERROR_CODES}
   * @param {string} message human-readable detail
   * @param {{retriable?: boolean, cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'JournalError';
    this.code = code;
    this.retriable = options.retriable === true;
  }
}

function fail(code, message, options) {
  throw new JournalError(code, message, options);
}

/* -------------------------------------------------------------- validation */

function hasLoneSurrogate(value) {
  return LONE_SURROGATE.test(value);
}

function assertIdentifier(value, field) {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be a string`);
  }
  if (value.length === 0) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must not be empty`);
  }
  if (value.length > IDENTIFIER_MAX_CHARS) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be at most ${IDENTIFIER_MAX_CHARS} characters`);
  }
  if (hasLoneSurrogate(value)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be well-formed UTF-16 (no lone surrogates)`);
  }
  if (CONTROL_CHARACTER.test(value)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must not contain control characters`);
  }
  return value;
}

function assertText(value, field) {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be a string`);
  }
  if (hasLoneSurrogate(value)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be well-formed UTF-16 (no lone surrogates)`);
  }
  if (Buffer.byteLength(value, 'utf8') > TEXT_MAX_BYTES) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be at most ${TEXT_MAX_BYTES} bytes of UTF-8`);
  }
  return value;
}

function assertVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be a positive safe integer`);
  }
  return value;
}

function assertBoundedLimit(value, fallback, max, field) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be a positive safe integer`);
  }
  return Math.min(value, max);
}

/**
 * Deterministic JSON-ish serialization: object keys sorted, no whitespace,
 * plain objects only, finite numbers only, no cycles, bounded depth.
 * Used so that two structurally equal drafts always hash identically and
 * structurally different drafts never collide by formatting.
 */
function canonicalize(value, depth, seen) {
  if (depth > DRAFT_MAX_DEPTH) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `draft must not nest deeper than ${DRAFT_MAX_DEPTH} levels`);
  }
  if (value === null) return 'null';

  const type = typeof value;

  if (type === 'string') {
    if (hasLoneSurrogate(value)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'draft strings must be well-formed UTF-16');
    }
    return JSON.stringify(value);
  }
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'draft numbers must be finite');
    }
    return JSON.stringify(value);
  }
  if (type === 'object') {
    if (seen.has(value)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'draft must not contain cycles');
    }
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
      const parts = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        parts[i] = canonicalize(value[i], depth + 1, seen);
      }
      out = `[${parts.join(',')}]`;
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        fail(ERROR_CODES.INVALID_ARGUMENT, 'draft objects must be plain objects');
      }
      const keys = Object.keys(value).sort();
      const parts = new Array(keys.length);
      for (let i = 0; i < keys.length; i += 1) {
        parts[i] = `${JSON.stringify(keys[i])}:${canonicalize(value[keys[i]], depth + 1, seen)}`;
      }
      out = `{${parts.join(',')}}`;
    }
    seen.delete(value);
    return out;
  }

  fail(ERROR_CODES.INVALID_ARGUMENT, `draft must not contain a value of type ${type}`);
}

/** Length-prefixed SHA-256 so adjacent fields can never be confused with each other. */
function sha256Hex(parts) {
  const hash = createHash('sha256');
  for (const [label, value] of parts) {
    const labelBytes = Buffer.from(label, 'utf8');
    const valueBytes = Buffer.from(value, 'utf8');
    hash.update(`${labelBytes.length}:`);
    hash.update(labelBytes);
    hash.update(`${valueBytes.length}:`);
    hash.update(valueBytes);
  }
  return hash.digest('hex');
}

/* ------------------------------------------------------------------ schema */

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS items (
     seq          INTEGER PRIMARY KEY AUTOINCREMENT,
     id           TEXT    NOT NULL UNIQUE,
     tenant_id    TEXT    NOT NULL,
     source       TEXT    NOT NULL,
     event_id     TEXT    NOT NULL,
     kind         TEXT    NOT NULL,
     body         TEXT    NOT NULL,
     payload_hash TEXT    NOT NULL,
     state        TEXT    NOT NULL,
     version      INTEGER NOT NULL,
     assignee     TEXT,
     author       TEXT,
     draft        TEXT,
     draft_hash   TEXT,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     UNIQUE (tenant_id, source, event_id)
   )`,
  `CREATE INDEX IF NOT EXISTS items_tenant_seq ON items (tenant_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS items_tenant_state ON items (tenant_id, state)`,
  `CREATE TABLE IF NOT EXISTS transitions (
     seq        INTEGER PRIMARY KEY AUTOINCREMENT,
     item_id    TEXT    NOT NULL,
     tenant_id  TEXT    NOT NULL,
     version    INTEGER NOT NULL,
     from_state TEXT    NOT NULL,
     to_state   TEXT    NOT NULL,
     actor      TEXT    NOT NULL,
     at         INTEGER NOT NULL,
     draft_hash TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS transitions_item ON transitions (item_id, tenant_id, seq)`,
];

/* ------------------------------------------------------------------- rows */

function rowToItem(row) {
  if (row === undefined) return null;
  return {
    id: row.id,
    state: row.state,
    version: Number(row.version),
    source: row.source,
    eventId: row.event_id,
    kind: row.kind,
    body: row.body,
    payloadHash: row.payload_hash,
    assignee: row.assignee ?? null,
    author: row.author ?? null,
    draft: row.draft ?? null,
    draftHash: row.draft_hash ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToSummary(row) {
  return {
    id: row.id,
    state: row.state,
    version: Number(row.version),
    source: row.source,
    eventId: row.event_id,
    kind: row.kind,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToTransition(row) {
  return {
    version: Number(row.version),
    fromState: row.from_state,
    toState: row.to_state,
    actor: row.actor,
    at: Number(row.at),
    draftHash: row.draft_hash ?? null,
  };
}

/* ------------------------------------------------------------------ journal */

class Journal {
  #db;
  #tenantId;
  #clock;
  #closed = false;
  #inTransaction = false;
  #statements;

  /**
   * Use {@link openJournal}; the constructor is not part of the public API.
   * @param {DatabaseSync} db
   * @param {string} tenantId
   * @param {() => number} clock
   */
  constructor(db, tenantId, clock) {
    this.#db = db;
    this.#tenantId = tenantId;
    this.#clock = clock;

    const prepare = (sql) => db.prepare(sql);
    this.#statements = Object.freeze({
      selectByKey: prepare(
        'SELECT * FROM items WHERE tenant_id = ? AND source = ? AND event_id = ?',
      ),
      selectById: prepare('SELECT * FROM items WHERE id = ? AND tenant_id = ?'),
      insertItem: prepare(
        `INSERT INTO items (id, tenant_id, source, event_id, kind, body, payload_hash,
                            state, version, assignee, author, draft, draft_hash,
                            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ),
      claim: prepare(
        `UPDATE items SET state = 'CLAIMED', assignee = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ? AND state = 'READY'`,
      ),
      submitDraft: prepare(
        `UPDATE items SET state = 'REVIEW_REQUIRED', draft = ?, draft_hash = ?, author = ?,
                          version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ? AND state = 'CLAIMED' AND assignee = ?`,
      ),
      review: prepare(
        `UPDATE items SET state = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ? AND state = 'REVIEW_REQUIRED'`,
      ),
      markRecovery: prepare(
        `UPDATE items SET state = 'RECOVERY_REQUIRED', version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ? AND state = 'CLAIMED'`,
      ),
      recover: prepare(
        `UPDATE items SET state = 'READY', assignee = NULL, author = NULL, draft = NULL,
                          draft_hash = NULL, version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ? AND state = 'RECOVERY_REQUIRED'`,
      ),
      insertTransition: prepare(
        `INSERT INTO transitions (item_id, tenant_id, version, from_state, to_state, actor, at, draft_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      list: prepare(
        `SELECT id, state, version, source, event_id, kind, created_at, updated_at
           FROM items WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?`,
      ),
      history: prepare(
        `SELECT version, from_state, to_state, actor, at, draft_hash
           FROM transitions WHERE item_id = ? AND tenant_id = ? ORDER BY seq ASC LIMIT ?`,
      ),
    });
  }

  /* ---------------------------------------------------------- public API */

  /**
   * Record an inbound event. Idempotent on `(source, eventId)`.
   *
   * @param {{source: string, eventId: string, kind: string, body: string}} input
   * @returns {{id: string, status: 'created' | 'duplicate', state: string, version: number}}
   * @throws {JournalError} `E_INVALID_ARGUMENT`, `E_CONFLICT`
   */
  submit(input) {
    this.#assertOpen();
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'submit expects an object');
    }

    const source = assertIdentifier(input.source, 'source');
    const eventId = assertIdentifier(input.eventId, 'eventId');
    const kind = input.kind;
    if (typeof kind !== 'string' || !KINDS.includes(kind)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `kind must be one of ${KINDS.join(', ')}`);
    }
    const body = assertText(input.body, 'body');

    const payloadHash = sha256Hex([
      ['payload', '1'],
      ['tenant', this.#tenantId],
      ['source', source],
      ['eventId', eventId],
      ['kind', kind],
      ['body', body],
    ]);
    // Derived, not random: equal identity always maps to the same record ID.
    const id = `itm_${sha256Hex([
      ['identity', '1'],
      ['tenant', this.#tenantId],
      ['source', source],
      ['eventId', eventId],
    ]).slice(0, 40)}`;

    return this.#transaction(() => {
      const existing = this.#statements.selectByKey.get(this.#tenantId, source, eventId);
      if (existing !== undefined) {
        if (existing.payload_hash !== payloadHash) {
          fail(
            ERROR_CODES.CONFLICT,
            'an event with this source and eventId already exists with different content',
          );
        }
        return {
          id: existing.id,
          status: 'duplicate',
          state: existing.state,
          version: Number(existing.version),
        };
      }

      const now = this.#now();
      this.#statements.insertItem.run(
        id, this.#tenantId, source, eventId, kind, body, payloadHash,
        STATES.READY, 1, now, now,
      );
      this.#statements.insertTransition.run(
        id, this.#tenantId, 1, 'ABSENT', STATES.READY, source, now, null,
      );
      return { id, status: 'created', state: STATES.READY, version: 1 };
    });
  }

  /**
   * Take ownership of a READY item. Exactly one caller can win a given version.
   *
   * @param {{id: string, actor: string, expectedVersion: number}} input
   * @returns {{id: string, state: string, version: number, assignee: string}}
   */
  claim(input) {
    this.#assertOpen();
    const { id, actor, expectedVersion } = this.#transitionArgs(input, 'claim');

    return this.#transaction(() => {
      const row = this.#requireItem(id);
      this.#assertVersionMatches(row, expectedVersion);
      this.#assertNotTerminal(row);

      if (row.state !== STATES.READY) {
        fail(ERROR_CODES.INVALID_STATE, `cannot claim an item in state ${row.state}`);
      }

      const now = this.#now();
      const result = this.#statements.claim.run(actor, now, id, this.#tenantId, expectedVersion);
      if (Number(result.changes) !== 1) {
        fail(ERROR_CODES.STALE_VERSION, 'the item changed while this claim was being applied');
      }
      this.#statements.insertTransition.run(
        id, this.#tenantId, expectedVersion + 1, STATES.READY, STATES.CLAIMED, actor, now, null,
      );
      return { id, state: STATES.CLAIMED, version: expectedVersion + 1, assignee: actor };
    });
  }

  /**
   * Hand a draft up for review. Only the assigned actor, only while CLAIMED.
   *
   * @param {{id: string, actor: string, expectedVersion: number, draft: string | object}} input
   * @returns {{id: string, state: string, version: number, draftHash: string}}
   */
  submitDraft(input) {
    this.#assertOpen();
    const { id, actor, expectedVersion } = this.#transitionArgs(input, 'submitDraft');

    if (!Object.prototype.hasOwnProperty.call(input, 'draft') || input.draft === undefined) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'draft is required');
    }
    const canonicalDraft = this.#canonicalDraft(input.draft);
    const draftHash = sha256Hex([['draft', '1'], ['text', canonicalDraft]]);

    return this.#transaction(() => {
      const row = this.#requireItem(id);
      this.#assertVersionMatches(row, expectedVersion);
      this.#assertNotTerminal(row);

      if (row.state !== STATES.CLAIMED) {
        fail(ERROR_CODES.INVALID_STATE, `cannot submit a draft for an item in state ${row.state}`);
      }
      if (row.assignee !== actor) {
        fail(ERROR_CODES.WRONG_ACTOR, 'only the actor holding the claim may submit a draft');
      }

      const now = this.#now();
      const result = this.#statements.submitDraft.run(
        canonicalDraft, draftHash, actor, now, id, this.#tenantId, expectedVersion, actor,
      );
      if (Number(result.changes) !== 1) {
        fail(ERROR_CODES.STALE_VERSION, 'the item changed while this draft was being applied');
      }
      this.#statements.insertTransition.run(
        id, this.#tenantId, expectedVersion + 1, STATES.CLAIMED, STATES.REVIEW_REQUIRED,
        actor, now, draftHash,
      );
      return { id, state: STATES.REVIEW_REQUIRED, version: expectedVersion + 1, draftHash };
    });
  }

  /**
   * Approve or reject the current draft. Must be a different actor from the
   * author, must name the exact current draft hash, and is final.
   *
   * Approving a draft records a decision. It does not send, publish or execute
   * anything.
   *
   * @param {{id: string, actor: string, expectedVersion: number, draftHash: string, decision: 'ACCEPT' | 'REJECT'}} input
   * @returns {{id: string, state: string, version: number, decision: string}}
   */
  review(input) {
    this.#assertOpen();
    const { id, actor, expectedVersion } = this.#transitionArgs(input, 'review');

    const decision = input.decision;
    if (typeof decision !== 'string' || !Object.prototype.hasOwnProperty.call(DECISIONS, decision)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'decision must be ACCEPT or REJECT');
    }
    const draftHash = input.draftHash;
    if (typeof draftHash !== 'string' || draftHash.length === 0 || draftHash.length > 256) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'draftHash must be a non-empty string');
    }

    const nextState = DECISIONS[decision];

    return this.#transaction(() => {
      const row = this.#requireItem(id);
      this.#assertVersionMatches(row, expectedVersion);
      this.#assertNotTerminal(row);

      if (row.state !== STATES.REVIEW_REQUIRED) {
        fail(ERROR_CODES.INVALID_STATE, `cannot review an item in state ${row.state}`);
      }
      if (row.draft_hash !== draftHash) {
        fail(ERROR_CODES.DRAFT_HASH_MISMATCH, 'draftHash does not match the draft under review');
      }
      if (row.author !== null && row.author === actor) {
        fail(ERROR_CODES.SELF_REVIEW, 'the author of a draft may not review it');
      }

      const now = this.#now();
      const result = this.#statements.review.run(
        nextState, now, id, this.#tenantId, expectedVersion,
      );
      if (Number(result.changes) !== 1) {
        fail(ERROR_CODES.STALE_VERSION, 'the item changed while this review was being applied');
      }
      this.#statements.insertTransition.run(
        id, this.#tenantId, expectedVersion + 1, STATES.REVIEW_REQUIRED, nextState,
        actor, now, draftHash,
      );
      return { id, state: nextState, version: expectedVersion + 1, decision };
    });
  }

  /**
   * Explicitly park a CLAIMED item because its worker is presumed gone.
   * A persisted CLAIMED item is never reassigned implicitly; this is the only
   * way out of a claim, short of the claim holder finishing the work.
   *
   * Host policy on who may do this (operators only, typically) is outside this
   * library.
   *
   * @param {{id: string, actor: string, expectedVersion: number}} input
   * @returns {{id: string, state: string, version: number}}
   */
  markRecoveryRequired(input) {
    this.#assertOpen();
    const { id, actor, expectedVersion } = this.#transitionArgs(input, 'markRecoveryRequired');

    return this.#transaction(() => {
      const row = this.#requireItem(id);
      this.#assertVersionMatches(row, expectedVersion);
      this.#assertNotTerminal(row);

      if (row.state !== STATES.CLAIMED) {
        fail(ERROR_CODES.INVALID_STATE, `cannot flag an item in state ${row.state} for recovery`);
      }

      const now = this.#now();
      const result = this.#statements.markRecovery.run(now, id, this.#tenantId, expectedVersion);
      if (Number(result.changes) !== 1) {
        fail(ERROR_CODES.STALE_VERSION, 'the item changed while recovery was being requested');
      }
      this.#statements.insertTransition.run(
        id, this.#tenantId, expectedVersion + 1, STATES.CLAIMED, STATES.RECOVERY_REQUIRED,
        actor, now, null,
      );
      return { id, state: STATES.RECOVERY_REQUIRED, version: expectedVersion + 1 };
    });
  }

  /**
   * Return a parked item to READY so it can be claimed again.
   *
   * The version increments, which is what makes a surviving old worker
   * harmless: its `expectedVersion` and its `assignee` claim both become stale.
   *
   * @param {{id: string, actor: string, expectedVersion: number}} input
   * @returns {{id: string, state: string, version: number, assignee: null}}
   */
  recover(input) {
    this.#assertOpen();
    const { id, actor, expectedVersion } = this.#transitionArgs(input, 'recover');

    return this.#transaction(() => {
      const row = this.#requireItem(id);
      this.#assertVersionMatches(row, expectedVersion);
      this.#assertNotTerminal(row);

      if (row.state !== STATES.RECOVERY_REQUIRED) {
        fail(ERROR_CODES.INVALID_STATE, `cannot recover an item in state ${row.state}`);
      }

      const now = this.#now();
      const result = this.#statements.recover.run(now, id, this.#tenantId, expectedVersion);
      if (Number(result.changes) !== 1) {
        fail(ERROR_CODES.STALE_VERSION, 'the item changed while recovery was being applied');
      }
      this.#statements.insertTransition.run(
        id, this.#tenantId, expectedVersion + 1, STATES.RECOVERY_REQUIRED, STATES.READY,
        actor, now, null,
      );
      return { id, state: STATES.READY, version: expectedVersion + 1, assignee: null };
    });
  }

  /**
   * Read one item, including its body and current draft.
   *
   * A foreign ID and a nonexistent ID are indistinguishable: both raise
   * `E_NOT_FOUND`.
   *
   * @param {{id: string}} input
   * @returns {object}
   */
  get(input) {
    this.#assertOpen();
    const id = this.#idArg(input, 'get');
    const row = this.#statements.selectById.get(id, this.#tenantId);
    if (row === undefined) {
      fail(ERROR_CODES.NOT_FOUND, 'no such item');
    }
    return rowToItem(row);
  }

  /**
   * Summaries for this tenant, newest first. Never returns body or draft text.
   *
   * @param {{limit?: number}} [input]
   * @returns {object[]}
   */
  list(input = {}) {
    this.#assertOpen();
    if (input !== null && typeof input !== 'object') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'list expects an object');
    }
    const limit = assertBoundedLimit(input?.limit, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, 'limit');
    return this.#statements.list.all(this.#tenantId, limit).map(rowToSummary);
  }

  /**
   * Audit trail for one item, oldest first. Contains no body or draft text.
   *
   * @param {{id: string, limit?: number}} input
   * @returns {object[]}
   */
  history(input) {
    this.#assertOpen();
    const id = this.#idArg(input, 'history');
    const limit = assertBoundedLimit(input?.limit, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, 'limit');

    // Confirm the item is ours before returning anything, so history leaks
    // nothing about IDs belonging to other tenants.
    const exists = this.#statements.selectById.get(id, this.#tenantId);
    if (exists === undefined) {
      fail(ERROR_CODES.NOT_FOUND, 'no such item');
    }
    return this.#statements.history.all(id, this.#tenantId, limit).map(rowToTransition);
  }

  /** Close the database handle. Idempotent; every later call raises `E_CLOSED`. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.close();
    } catch (error) {
      throw new JournalError(ERROR_CODES.DATABASE, 'failed to close the database', { cause: error });
    }
  }

  /* ------------------------------------------------------- internals */

  #assertOpen() {
    if (this.#closed) {
      fail(ERROR_CODES.CLOSED, 'this journal has been closed');
    }
  }

  #transitionArgs(input, operation) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `${operation} expects an object`);
    }
    return {
      id: assertIdentifier(input.id, 'id'),
      actor: assertIdentifier(input.actor, 'actor'),
      expectedVersion: assertVersion(input.expectedVersion, 'expectedVersion'),
    };
  }

  #idArg(input, operation) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `${operation} expects an object`);
    }
    return assertIdentifier(input.id, 'id');
  }

  #requireItem(id) {
    const row = this.#statements.selectById.get(id, this.#tenantId);
    if (row === undefined) {
      fail(ERROR_CODES.NOT_FOUND, 'no such item');
    }
    return row;
  }

  #assertVersionMatches(row, expectedVersion) {
    if (Number(row.version) !== expectedVersion) {
      fail(
        ERROR_CODES.STALE_VERSION,
        `expected version ${expectedVersion} but the item is at version ${row.version}`,
      );
    }
  }

  #assertNotTerminal(row) {
    if (TERMINAL_STATES.includes(row.state)) {
      fail(ERROR_CODES.TERMINAL, `an item in state ${row.state} is final and cannot change`);
    }
  }

  #canonicalDraft(draft) {
    const text = typeof draft === 'string' ? assertText(draft, 'draft') : canonicalize(draft, 0, new Set());
    if (Buffer.byteLength(text, 'utf8') > TEXT_MAX_BYTES) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `draft must be at most ${TEXT_MAX_BYTES} bytes of UTF-8`);
    }
    return text;
  }

  #now() {
    let value;
    try {
      value = this.#clock();
    } catch (error) {
      throw new JournalError(ERROR_CODES.INVALID_ARGUMENT, 'clock threw', { cause: error });
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'clock must return a non-negative safe integer of epoch milliseconds');
    }
    return value;
  }

  #transaction(work) {
    if (this.#inTransaction) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'nested transactions are not supported');
    }
    try {
      this.#db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw this.#mapError(error);
    }
    this.#inTransaction = true;
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // A failed rollback means the transaction is already gone; the original
        // error is the one worth reporting.
      }
      throw this.#mapError(error);
    } finally {
      this.#inTransaction = false;
    }
  }

  #mapError(error) {
    if (error instanceof JournalError) return error;
    const message = String(error?.message ?? error);
    if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)) {
      return new JournalError(ERROR_CODES.BUSY, 'the database is busy; retry the operation', {
        retriable: true,
        cause: error,
      });
    }
    return new JournalError(ERROR_CODES.DATABASE, message, { cause: error });
  }
}

/* -------------------------------------------------------------------- open */

/**
 * Read the stored schema version.
 *
 * `PRAGMA user_version` returns exactly one column, so taking the first value
 * avoids depending on how the driver names it.
 */
function readSchemaVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  if (row === undefined) return 0;
  const values = Object.values(row);
  return values.length === 0 ? 0 : Number(values[0]);
}

function migrate(db) {
  const version = readSchemaVersion(db);

  if (version === SCHEMA_VERSION) return;
  if (version !== 0) {
    fail(
      ERROR_CODES.SCHEMA_VERSION,
      `database schema version ${version} is not supported; this build speaks version ${SCHEMA_VERSION}`,
    );
  }

  // Fresh database. Take an immediate lock so two processes opening the same
  // new file cannot both decide to create it; CREATE ... IF NOT EXISTS keeps
  // the loser's work harmless.
  db.exec('BEGIN IMMEDIATE');
  try {
    const rechecked = readSchemaVersion(db);
    if (rechecked !== 0 && rechecked !== SCHEMA_VERSION) {
      fail(
        ERROR_CODES.SCHEMA_VERSION,
        `database schema version ${rechecked} is not supported; this build speaks version ${SCHEMA_VERSION}`,
      );
    }
    for (const statement of SCHEMA_STATEMENTS) {
      db.exec(statement);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore: the original error is what matters.
    }
    throw error instanceof JournalError
      ? error
      : new JournalError(ERROR_CODES.DATABASE, String(error?.message ?? error), { cause: error });
  }
}

/**
 * Open (or create) a journal bound to one tenant.
 *
 * @param {{dbPath: string, tenantId: string, clock?: () => number}} options
 *   `dbPath` — SQLite file path or `':memory:'`. `tenantId` — the tenant this
 *   handle is permanently bound to; there is no way to override it later.
 *   `clock` — optional `() => number` returning epoch milliseconds.
 * @returns {Journal}
 * @throws {JournalError} `E_INVALID_ARGUMENT`, `E_SCHEMA_VERSION`, `E_DATABASE`
 */
export function openJournal(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'openJournal expects an object');
  }

  const { dbPath, tenantId } = options;
  if (typeof dbPath !== 'string' || dbPath.length === 0) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'dbPath must be a non-empty string');
  }
  if (dbPath.includes('\u0000')) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'dbPath must not contain a NUL character');
  }
  assertIdentifier(tenantId, 'tenantId');

  const clock = options.clock === undefined ? Date.now : options.clock;
  if (typeof clock !== 'function') {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'clock must be a function returning epoch milliseconds');
  }

  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    migrate(db);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Ignore: opening failed, there is nothing to preserve.
    }
    if (error instanceof JournalError) throw error;
    const message = String(error?.message ?? error);
    if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)) {
      throw new JournalError(ERROR_CODES.BUSY, 'the database is busy; retry opening the journal', {
        retriable: true,
        cause: error,
      });
    }
    throw new JournalError(ERROR_CODES.DATABASE, message, { cause: error });
  }

  return new Journal(db, tenantId, clock);
}

export default openJournal;
