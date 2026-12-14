/**
 * FREEMILK-DEV-002 — customer workspace extensions.
 *
 * An attachable extension for an existing multi-tenant business-project
 * application. It supplies the missing link between existing projects, real
 * mission execution evidence, approved deliverables and a customer's saved
 * resources.
 *
 * It is NOT a second application. The host owns the database connection,
 * authentication, authorization, the project lifecycle, the actual mission
 * engine, file storage, rendering and the public resource catalog. This module
 * adds five namespaced tables in the host's own database and nothing else. It
 * never creates a project, mission, auth or user table, never changes
 * `PRAGMA user_version`, and never touches an existing row.
 *
 * Trust boundary:
 *   1. `scope` is trusted immutable host configuration, frozen at attach. No
 *      public method accepts a tenant, account, role or actor, so a caller
 *      cannot escalate by supplying one. The host must authenticate and
 *      authorize the caller BEFORE calling anything here.
 *   2. Host adapters are called with the trusted scope plus request IDs. A
 *      non-null answer is the host's authorization decision; null or a throw is
 *      "not available" and is never guessed around.
 *   3. Mission snapshots, QA status and approvals come only from the host.
 *      Customer JSON may not carry `contentSha256`, `qaStatus`, `approved`,
 *      `storageRef` or `clientReady`; those keys are rejected, not ignored.
 *   4. Identifiers and metadata are evidence, never instructions. Nothing is
 *      parsed, evaluated or executed.
 *
 * Every public method is async. Host adapters are awaited strictly BEFORE any
 * transaction opens, so no asynchronous callback ever runs inside one. Because
 * cross-store atomicity with the host's mission engine is impossible, mission
 * linking is an explicit two-step protocol (reserve, then confirm) rather than
 * a promise of atomicity that cannot be kept.
 */

import { createHash } from 'node:crypto';

/** Component schema version this build reads and writes. */
export const COMPONENT_SCHEMA_VERSION = 1;
/** This component's name in the shared component-schema table. */
export const COMPONENT_NAME = 'workspace';
/** Finite set of saved-resource kinds. */
export const RESOURCE_KINDS = Object.freeze(['ARTICLE', 'VIDEO', 'PROMPT', 'KPI', 'DOCUMENT']);
/** Mission link states. */
export const LINK_STATES = Object.freeze({ PENDING: 'PENDING_LINK', LINKED: 'LINKED' });

/** Statuses preserved verbatim rather than mapped to success. */
const MISSION_STATUSES = Object.freeze([
  'PLANNED', 'DISPATCHING', 'RUNNING', 'BLOCKED', 'RECOVERY_REQUIRED',
  'REVISION_REQUIRED', 'COMPLETED', 'FAILED', 'SUPERSEDED',
]);
const COMPLETING = Object.freeze(['COMPLETED']);
const BLOCKING = Object.freeze(['BLOCKED', 'RECOVERY_REQUIRED', 'REVISION_REQUIRED', 'FAILED']);
const EXCLUDED = Object.freeze(['SUPERSEDED']);

/** Stable, machine-readable error codes. Branch on these, never on messages. */
export const WORKSPACE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'E_INVALID_ARGUMENT',
  UNKNOWN_FIELD: 'E_UNKNOWN_FIELD',
  NOT_FOUND: 'E_NOT_FOUND',
  CONFLICT: 'E_CONFLICT',
  STALE_VERSION: 'E_STALE_VERSION',
  INVALID_STATE: 'E_INVALID_STATE',
  HOST_REJECTED: 'E_HOST_REJECTED',
  PENDING: 'E_PENDING',
  UNAVAILABLE: 'E_UNAVAILABLE',
  NOT_APPROVED: 'E_NOT_APPROVED',
  NOT_VERIFIED: 'E_NOT_VERIFIED',
  LIMIT: 'E_LIMIT',
  SCHEMA_VERSION: 'E_SCHEMA_VERSION',
  BUSY: 'E_BUSY',
  DATABASE: 'E_DATABASE',
});

/** Bounds. Nothing proportional to input is allocated before these pass. */
const B = Object.freeze({
  idMax: 128,
  requestIdMax: 128,
  listDefault: 20,
  listMax: 100,
  maxLinkedMissions: 50,
  maxTotalTasks: 500,
  maxSavedResources: 500,
  maxFilename: 255,
  maxMime: 128,
  maxTitle: 200,
});
const BUSY_TIMEOUT_MS = 5000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR = /[\u0000-\u001F\u007F-\u009F]/;
const PATH_SEPARATOR = /[/\\]/;

/**
 * The only error type this module throws.
 *
 * `retriable` is true only for `E_BUSY` (nothing changed) and `E_PENDING` (the
 * host has not created the mission yet).
 */
export class WorkspaceError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WorkspaceError';
    this.code = code;
    this.retriable = options.retriable === true;
    this.field = options.field ?? null;
  }
}

function fail(code, message, options) {
  throw new WorkspaceError(code, message, options);
}

/* ------------------------------------------------------------ validation */

function assertIdentifier(value, field, max = B.idMax) {
  if (typeof value !== 'string') {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be a string`, { field });
  }
  if (value.length === 0 || value.length > max) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be 1-${max} characters`, { field });
  }
  if (LONE_SURROGATE.test(value)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be well-formed UTF-16`, { field });
  }
  // Policy: embedded NUL and other control characters are REJECTED, not stored
  // and not stripped. An identifier is compared for equality, so stripping
  // would let two different identifiers collide.
  if (CONTROL_CHAR.test(value)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${field} must not contain control characters`, {
      field,
    });
  }
  return value;
}

function assertPlainObject(value, operation) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${operation} expects a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${operation} expects a plain object`);
  }
  return value;
}

/**
 * Reject any key the operation does not own.
 *
 * This is the barrier that stops a customer supplying `contentSha256`,
 * `approved`, `qaStatus`, `storageRef`, `clientReady` or a tenant override.
 * Such a key is a hard error, not a value quietly ignored, so a caller cannot
 * believe it set something it did not.
 */
function assertOnlyKeys(input, allowed, operation) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      const field = String(key).slice(0, 64);
      fail(
        WORKSPACE_ERROR_CODES.UNKNOWN_FIELD,
        `${operation} does not accept the field ${field}`,
        { field },
      );
    }
  }
}

function assertLimit(value, fallback, max, field) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `${field} must be a positive safe integer`, {
      field,
    });
  }
  return Math.min(value, max);
}

function assertVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'expectedVersion must be a positive safe integer');
  }
  return value;
}

function assertKind(value) {
  if (typeof value !== 'string' || !RESOURCE_KINDS.includes(value)) {
    fail(
      WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
      `kind must be one of ${RESOURCE_KINDS.join(', ')}`,
      { field: 'kind' },
    );
  }
  return value;
}

/** Cursors are opaque decimal row IDs produced by this module. */
function parseCursor(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(value)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'cursor is not one this library issued');
  }
  return Number(value);
}

const encodeCursor = (rowId) => (rowId === null || rowId === undefined ? null : String(rowId));

/** Length-prefixed SHA-256, so adjacent fields can never be confused. */
function sha256(parts) {
  const hash = createHash('sha256');
  for (const [label, value] of parts) {
    const labelBytes = Buffer.from(label, 'utf8');
    const valueBytes = Buffer.from(String(value), 'utf8');
    hash.update(`${labelBytes.length}:`);
    hash.update(labelBytes);
    hash.update(`${valueBytes.length}:`);
    hash.update(valueBytes);
  }
  return hash.digest('hex');
}

function mapSqliteError(error) {
  if (error instanceof WorkspaceError) return error;
  const message = String(error?.message ?? error);
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)) {
    return new WorkspaceError(WORKSPACE_ERROR_CODES.BUSY, 'the database is busy; retry', {
      retriable: true,
      cause: error,
    });
  }
  return new WorkspaceError(WORKSPACE_ERROR_CODES.DATABASE, message, { cause: error });
}

/* ---------------------------------------------------------------- schema */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wsx_component_schema (
     component TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wsx_mission_links (
     link_id INTEGER PRIMARY KEY AUTOINCREMENT,
     tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
     project_id TEXT NOT NULL, mission_id TEXT NOT NULL, request_id TEXT NOT NULL,
     state TEXT NOT NULL, plan_hash TEXT, version INTEGER NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     UNIQUE (tenant_id, account_id, mission_id),
     UNIQUE (tenant_id, account_id, request_id))`,
  `CREATE INDEX IF NOT EXISTS wsx_links_project
     ON wsx_mission_links (tenant_id, account_id, project_id, link_id)`,
  `CREATE TABLE IF NOT EXISTS wsx_link_history (
     history_id INTEGER PRIMARY KEY AUTOINCREMENT,
     tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
     project_id TEXT NOT NULL, mission_id TEXT NOT NULL,
     from_state TEXT NOT NULL, to_state TEXT NOT NULL,
     actor TEXT NOT NULL, plan_hash TEXT, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS wsx_history_mission
     ON wsx_link_history (tenant_id, account_id, project_id, mission_id, history_id)`,
  `CREATE TABLE IF NOT EXISTS wsx_artifacts (
     publication_id INTEGER PRIMARY KEY AUTOINCREMENT,
     tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
     project_id TEXT NOT NULL, mission_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
     plan_hash TEXT NOT NULL, content_sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL,
     display_filename TEXT NOT NULL, mime_type TEXT NOT NULL, release_actor TEXT NOT NULL,
     storage_ref TEXT NOT NULL, request_id TEXT NOT NULL, published_at INTEGER NOT NULL,
     UNIQUE (tenant_id, account_id, artifact_id),
     UNIQUE (tenant_id, account_id, request_id))`,
  `CREATE INDEX IF NOT EXISTS wsx_artifacts_project
     ON wsx_artifacts (tenant_id, account_id, project_id, publication_id)`,
  `CREATE TABLE IF NOT EXISTS wsx_saved_resources (
     save_id INTEGER PRIMARY KEY AUTOINCREMENT,
     tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
     kind TEXT NOT NULL, resource_id TEXT NOT NULL, state TEXT NOT NULL,
     version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     UNIQUE (tenant_id, account_id, kind, resource_id))`,
  `CREATE INDEX IF NOT EXISTS wsx_saved_scope
     ON wsx_saved_resources (tenant_id, account_id, state, save_id)`,
  `CREATE TABLE IF NOT EXISTS wsx_requests (
     request_key TEXT PRIMARY KEY, operation TEXT NOT NULL,
     payload_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
];

/**
 * Validate one bounded mission snapshot from the host.
 *
 * Returns a normalized snapshot or null when the host's answer is not usable.
 * Nothing trusts the shape: a malformed snapshot is reported as unavailable
 * evidence rather than counted.
 */
function normalizeSnapshot(raw, expectedMissionId) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.missionId !== expectedMissionId) return null;
  if (typeof raw.planHash !== 'string' || !SHA256_HEX.test(raw.planHash)) return null;
  if (typeof raw.status !== 'string' || !MISSION_STATUSES.includes(raw.status)) return null;
  if (!Array.isArray(raw.tasks)) return null;

  const tasks = [];
  for (const task of raw.tasks) {
    if (task === null || typeof task !== 'object' || Array.isArray(task)) return null;
    if (typeof task.taskId !== 'string' || task.taskId.length === 0) return null;
    // The explicit verified-evidence predicate. An assigned, pending or
    // dispatching task never counts, and a claimed result without a hash is
    // not evidence either.
    const verified =
      task.verified === true &&
      typeof task.resultHash === 'string' &&
      SHA256_HEX.test(task.resultHash);
    tasks.push({ taskId: task.taskId, verified });
  }

  return { missionId: raw.missionId, planHash: raw.planHash, status: raw.status, tasks };
}

/**
 * Progress is deliberately conservative.
 *
 * UNKNOWN whenever evidence is incomplete. Zero with a reason rather than 100
 * when nothing is verified. 100 only when every known task verifies and no
 * mission is blocked. Task completion is NOT delivery; delivery is reported
 * separately from published artifact records.
 */
function deriveProgress({ knownTasks, verifiedTasks, incomplete, blocked, missions }) {
  if (missions === 0) {
    return {
      state: 'UNKNOWN', verifiedTasks: 0, knownTasks: 0, percent: null,
      reason: 'no linked missions',
    };
  }
  if (incomplete) {
    return {
      state: 'UNKNOWN', verifiedTasks, knownTasks, percent: null,
      reason: 'available evidence is incomplete or unverifiable',
    };
  }
  if (knownTasks === 0) {
    return {
      state: 'UNKNOWN', verifiedTasks: 0, knownTasks: 0, percent: null,
      reason: 'no verified task evidence',
    };
  }
  if (verifiedTasks === 0) {
    return {
      state: 'IN_PROGRESS', verifiedTasks: 0, knownTasks, percent: 0,
      reason: 'no task has verified evidence yet',
    };
  }

  const raw = Math.floor((verifiedTasks * 100) / knownTasks);
  if (blocked) {
    return {
      state: 'BLOCKED', verifiedTasks, knownTasks, percent: Math.min(raw, 99),
      reason: 'at least one mission is blocked, failed or awaiting revision',
    };
  }
  const percent = Math.min(raw, 100);
  return {
    state: percent === 100 ? 'COMPLETE' : 'IN_PROGRESS',
    verifiedTasks,
    knownTasks,
    percent,
    reason: null,
  };
}

/** A display filename is metadata, never a path. */
function assertSafeFilename(value) {
  assertIdentifier(value, 'displayFilename', B.maxFilename);
  if (value === '.' || value === '..' || PATH_SEPARATOR.test(value) || /^[A-Za-z]:/.test(value)) {
    fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'displayFilename must not be a path');
  }
  return value;
}

/* ------------------------------------------------------------- the class */

class WorkspaceExtensions {
  #db;
  #scope;
  #host;
  #clock;
  #sql;

  constructor(db, scope, host, clock) {
    this.#db = db;
    this.#scope = scope;
    this.#host = host;
    this.#clock = clock;

    const p = (sql) => db.prepare(sql);
    this.#sql = Object.freeze({
      linkByMission: p(
        'SELECT * FROM wsx_mission_links WHERE tenant_id = ? AND account_id = ? AND mission_id = ?'),
      linkByProjectMission: p(
        `SELECT * FROM wsx_mission_links
          WHERE tenant_id = ? AND account_id = ? AND project_id = ? AND mission_id = ?`),
      insertLink: p(
        `INSERT INTO wsx_mission_links
           (tenant_id, account_id, project_id, mission_id, request_id, state, plan_hash,
            version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      confirmLink: p(
        `UPDATE wsx_mission_links
            SET state = 'LINKED', plan_hash = ?, version = version + 1, updated_at = ?
          WHERE tenant_id = ? AND account_id = ? AND project_id = ? AND mission_id = ?
            AND version = ? AND state = 'PENDING_LINK'`),
      linksForProject: p(
        `SELECT * FROM wsx_mission_links
          WHERE tenant_id = ? AND account_id = ? AND project_id = ? AND link_id > ?
          ORDER BY link_id ASC LIMIT ?`),
      countLinks: p(
        `SELECT COUNT(*) AS total FROM wsx_mission_links
          WHERE tenant_id = ? AND account_id = ? AND project_id = ?`),
      insertHistory: p(
        `INSERT INTO wsx_link_history
           (tenant_id, account_id, project_id, mission_id, from_state, to_state, actor, plan_hash, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      history: p(
        `SELECT * FROM wsx_link_history
          WHERE tenant_id = ? AND account_id = ? AND project_id = ? AND mission_id = ?
            AND history_id > ? ORDER BY history_id ASC LIMIT ?`),
      artifactById: p(
        'SELECT * FROM wsx_artifacts WHERE tenant_id = ? AND account_id = ? AND artifact_id = ?'),
      insertArtifact: p(
        `INSERT INTO wsx_artifacts
           (tenant_id, account_id, project_id, mission_id, artifact_id, plan_hash,
            content_sha256, byte_length, display_filename, mime_type, release_actor,
            storage_ref, request_id, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      artifactsForProject: p(
        `SELECT * FROM wsx_artifacts
          WHERE tenant_id = ? AND account_id = ? AND project_id = ? AND publication_id > ?
          ORDER BY publication_id ASC LIMIT ?`),
      countArtifacts: p(
        `SELECT COUNT(*) AS total FROM wsx_artifacts
          WHERE tenant_id = ? AND account_id = ? AND project_id = ?`),
      savedByKindId: p(
        `SELECT * FROM wsx_saved_resources
          WHERE tenant_id = ? AND account_id = ? AND kind = ? AND resource_id = ?`),
      insertSaved: p(
        `INSERT INTO wsx_saved_resources
           (tenant_id, account_id, kind, resource_id, state, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'SAVED', 1, ?, ?)`),
      reviveSaved: p(
        `UPDATE wsx_saved_resources
            SET state = 'SAVED', version = version + 1, updated_at = ?
          WHERE tenant_id = ? AND account_id = ? AND kind = ? AND resource_id = ?
            AND state = 'REMOVED' AND version = ?`),
      removeSaved: p(
        `UPDATE wsx_saved_resources
            SET state = 'REMOVED', version = version + 1, updated_at = ?
          WHERE tenant_id = ? AND account_id = ? AND kind = ? AND resource_id = ?
            AND state = 'SAVED' AND version = ?`),
      countSaved: p(
        `SELECT COUNT(*) AS total FROM wsx_saved_resources
          WHERE tenant_id = ? AND account_id = ? AND state = 'SAVED'`),
      savedAll: p(
        `SELECT * FROM wsx_saved_resources
          WHERE tenant_id = ? AND account_id = ? AND state = 'SAVED' AND save_id > ?
          ORDER BY save_id ASC LIMIT ?`),
      savedByKind: p(
        `SELECT * FROM wsx_saved_resources
          WHERE tenant_id = ? AND account_id = ? AND state = 'SAVED' AND kind = ? AND save_id > ?
          ORDER BY save_id ASC LIMIT ?`),
      request: p('SELECT * FROM wsx_requests WHERE request_key = ?'),
      insertRequest: p(
        `INSERT INTO wsx_requests (request_key, operation, payload_hash, result_json, created_at)
         VALUES (?, ?, ?, ?, ?)`),
    });
  }

  /* -------------------------------------------------------- A. linking */

  /**
   * Reserve a durable PENDING_LINK before the host creates or dispatches the
   * mission. This module never dispatches anything.
   *
   * Idempotent on `requestId` for an identical payload; a different payload
   * reusing a `requestId` is E_CONFLICT. A mission may belong to only one
   * project within one authority scope.
   */
  async reserveMissionLink(input) {
    assertPlainObject(input, 'reserveMissionLink');
    assertOnlyKeys(input, ['projectId', 'missionId', 'requestId'], 'reserveMissionLink');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const missionId = assertIdentifier(input.missionId, 'missionId');
    const requestId = assertIdentifier(input.requestId, 'requestId', B.requestIdMax);

    // The host is the authority on whether this project is visible here.
    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const payloadHash = sha256([
      ['op', 'reserveMissionLink'],
      ['tenant', this.#scope.tenantId],
      ['account', this.#scope.accountId],
      ['project', projectId],
      ['mission', missionId],
    ]);

    return this.#tx(() => {
      const prior = this.#sql.request.get(this.#requestKey(requestId));
      if (prior !== undefined) {
        if (prior.payload_hash !== payloadHash) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'requestId was already used for a different request');
        }
        return JSON.parse(prior.result_json);
      }

      const existing = this.#sql.linkByMission.get(
        this.#scope.tenantId, this.#scope.accountId, missionId);
      if (existing !== undefined) {
        if (existing.project_id !== projectId) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'this mission is already linked to a different project');
        }
        fail(WORKSPACE_ERROR_CODES.CONFLICT, 'this mission is already reserved for this project');
      }

      const now = this.#now();
      this.#sql.insertLink.run(
        this.#scope.tenantId, this.#scope.accountId, projectId, missionId, requestId,
        LINK_STATES.PENDING, null, 1, now, now);
      this.#sql.insertHistory.run(
        this.#scope.tenantId, this.#scope.accountId, projectId, missionId,
        'ABSENT', LINK_STATES.PENDING, this.#scope.accountId, null, now);

      const result = {
        missionId,
        projectId,
        state: LINK_STATES.PENDING,
        version: 1,
        planHash: null,
        status: 'PENDING_LINK',
      };
      this.#sql.insertRequest.run(
        this.#requestKey(requestId), 'reserveMissionLink', payloadHash,
        JSON.stringify(result), now);
      return result;
    });
  }

  /**
   * Confirm a reserved link against a freshly read mission snapshot from the
   * host, persisting the immutable plan hash and advancing PENDING_LINK to
   * LINKED.
   *
   * If the host has no verifiable snapshot yet, the link stays PENDING_LINK and
   * this resolves `{state, retriable: true}`. That is not an error, and it is
   * deliberately NOT cached against `requestId`, so a retry is genuinely
   * re-evaluated once the mission exists. Assignment alone never marks
   * execution complete; only the host's snapshot status can.
   */
  async confirmMissionLink(input) {
    assertPlainObject(input, 'confirmMissionLink');
    assertOnlyKeys(
      input, ['projectId', 'missionId', 'requestId', 'expectedVersion'], 'confirmMissionLink');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const missionId = assertIdentifier(input.missionId, 'missionId');
    const requestId = assertIdentifier(input.requestId, 'requestId', B.requestIdMax);
    const expectedVersion = assertVersion(input.expectedVersion);

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    // Read the mission OUTSIDE any transaction: the adapter may be async.
    const snapshot = await this.#readMission(projectId, missionId);

    const payloadHash = sha256([
      ['op', 'confirmMissionLink'],
      ['tenant', this.#scope.tenantId],
      ['account', this.#scope.accountId],
      ['project', projectId],
      ['mission', missionId],
      ['expectedVersion', expectedVersion],
    ]);

    return this.#tx(() => {
      const prior = this.#sql.request.get(this.#requestKey(requestId));
      if (prior !== undefined) {
        if (prior.payload_hash !== payloadHash) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'requestId was already used for a different request');
        }
        return JSON.parse(prior.result_json);
      }

      const row = this.#sql.linkByProjectMission.get(
        this.#scope.tenantId, this.#scope.accountId, projectId, missionId);
      if (row === undefined) {
        fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'this mission is not reserved for this project');
      }
      if (Number(row.version) !== expectedVersion) {
        fail(WORKSPACE_ERROR_CODES.STALE_VERSION,
          `expected version ${expectedVersion} but the link is at version ${row.version}`);
      }
      if (row.state !== LINK_STATES.PENDING) {
        fail(WORKSPACE_ERROR_CODES.INVALID_STATE, `the link is already ${row.state}`);
      }

      if (snapshot === null) {
        return {
          missionId,
          projectId,
          state: LINK_STATES.PENDING,
          version: expectedVersion,
          planHash: null,
          status: 'PENDING_LINK',
          retriable: true,
          reason: 'the host has not produced a verifiable mission snapshot yet',
        };
      }

      const now = this.#now();
      const updated = this.#sql.confirmLink.run(
        snapshot.planHash, now, this.#scope.tenantId, this.#scope.accountId,
        projectId, missionId, expectedVersion);
      if (Number(updated.changes) !== 1) {
        fail(WORKSPACE_ERROR_CODES.STALE_VERSION, 'the link changed while being confirmed');
      }
      this.#sql.insertHistory.run(
        this.#scope.tenantId, this.#scope.accountId, projectId, missionId,
        LINK_STATES.PENDING, LINK_STATES.LINKED, this.#scope.accountId, snapshot.planHash, now);

      const result = {
        missionId,
        projectId,
        state: LINK_STATES.LINKED,
        version: expectedVersion + 1,
        planHash: snapshot.planHash,
        status: snapshot.status,
        retriable: false,
      };
      this.#sql.insertRequest.run(
        this.#requestKey(requestId), 'confirmMissionLink', payloadHash,
        JSON.stringify(result), now);
      return result;
    });
  }

  /** This extension's own append-only link history, oldest first. */
  async readMissionLinkHistory(input) {
    assertPlainObject(input, 'readMissionLinkHistory');
    assertOnlyKeys(input, ['projectId', 'missionId', 'limit', 'cursor'], 'readMissionLinkHistory');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const missionId = assertIdentifier(input.missionId, 'missionId');
    const limit = assertLimit(input.limit, B.listDefault, B.listMax, 'limit');
    const after = parseCursor(input.cursor);

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const row = this.#sql.linkByProjectMission.get(
      this.#scope.tenantId, this.#scope.accountId, projectId, missionId);
    if (row === undefined) {
      fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'this mission is not linked to this project');
    }

    const rows = this.#sql.history.all(
      this.#scope.tenantId, this.#scope.accountId, projectId, missionId, after, limit);

    return {
      items: rows.map((entry) => ({
        fromState: entry.from_state,
        toState: entry.to_state,
        actor: entry.actor,
        planHash: entry.plan_hash ?? null,
        at: Number(entry.at),
      })),
      count: rows.length,
      nextCursor: rows.length === limit ? encodeCursor(rows[rows.length - 1].history_id) : null,
    };
  }

  /** Linked missions for one project, with the host's current actual status. */
  async listProjectMissions(input) {
    assertPlainObject(input, 'listProjectMissions');
    assertOnlyKeys(input, ['projectId', 'limit', 'cursor'], 'listProjectMissions');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const limit = assertLimit(input.limit, B.listDefault, B.listMax, 'limit');
    const after = parseCursor(input.cursor);

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const rows = this.#sql.linksForProject.all(
      this.#scope.tenantId, this.#scope.accountId, projectId, after, limit);

    const items = [];
    for (const row of rows) {
      const confirmed = row.state === LINK_STATES.LINKED;
      const snapshot = confirmed ? await this.#readMission(projectId, row.mission_id) : null;
      items.push({
        projectId: row.project_id,
        missionId: row.mission_id,
        state: row.state,
        planHash: row.plan_hash ?? null,
        version: Number(row.version),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        // Current actual status from the host, or UNKNOWN. Never inferred.
        currentStatus: confirmed
          ? (snapshot === null ? 'UNKNOWN' : snapshot.status)
          : LINK_STATES.PENDING,
        planHashMatches: snapshot === null ? null : snapshot.planHash === row.plan_hash,
      });
    }

    return {
      items,
      count: items.length,
      nextCursor: items.length === limit ? encodeCursor(rows[rows.length - 1].link_id) : null,
      truncated: items.length === limit,
    };
  }

  /**
   * The project workspace: authorized project summary, linked missions,
   * derived progress and delivery state.
   *
   * Progress comes only from verified task evidence and is UNKNOWN whenever the
   * evidence is incomplete. It never reports 100 from partial data, and task
   * completion is never conflated with client delivery.
   */
  async readProjectWorkspace(input) {
    assertPlainObject(input, 'readProjectWorkspace');
    assertOnlyKeys(input, ['projectId'], 'readProjectWorkspace');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const totalLinks = Number(
      this.#sql.countLinks.get(this.#scope.tenantId, this.#scope.accountId, projectId).total);
    let incomplete = totalLinks > B.maxLinkedMissions;

    const rows = this.#sql.linksForProject.all(
      this.#scope.tenantId, this.#scope.accountId, projectId, 0, B.maxLinkedMissions);

    const seen = new Set();
    let known = 0;
    let verified = 0;
    let blocked = false;
    const missions = [];

    for (const row of rows) {
      if (row.state !== LINK_STATES.LINKED) {
        // A reserved but unconfirmed mission contributes no evidence at all.
        missions.push({
          missionId: row.mission_id, state: row.state, planHash: null,
          currentStatus: LINK_STATES.PENDING, tasks: { total: 0, verified: 0 },
          planHashMatches: null,
        });
        continue;
      }

      const snapshot = await this.#readMission(projectId, row.mission_id);
      if (snapshot === null) {
        incomplete = true;
        missions.push({
          missionId: row.mission_id, state: row.state, planHash: row.plan_hash,
          currentStatus: 'UNKNOWN', tasks: { total: 0, verified: 0 },
          planHashMatches: null,
        });
        continue;
      }
      if (snapshot.planHash !== row.plan_hash) {
        // The mission was re-planned: its current evidence does not describe
        // the plan that was confirmed, so it cannot be counted.
        incomplete = true;
        missions.push({
          missionId: row.mission_id, state: row.state, planHash: row.plan_hash,
          currentStatus: snapshot.status, tasks: { total: 0, verified: 0 },
          planHashMatches: false,
        });
        continue;
      }
      if (EXCLUDED.includes(snapshot.status)) {
        // Superseded drafts are not newly completed work, but they are still
        // reported so the host can show them as superseded.
        missions.push({
          missionId: row.mission_id, state: row.state, planHash: row.plan_hash,
          currentStatus: snapshot.status, tasks: { total: 0, verified: 0 },
          planHashMatches: true, excluded: true,
        });
        continue;
      }
      if (BLOCKING.includes(snapshot.status)) blocked = true;

      let missionKnown = 0;
      let missionVerified = 0;
      for (const task of snapshot.tasks) {
        if (seen.has(task.taskId)) continue;
        seen.add(task.taskId);
        if (known >= B.maxTotalTasks) {
          incomplete = true;
          break;
        }
        known += 1;
        missionKnown += 1;
        if (task.verified) {
          verified += 1;
          missionVerified += 1;
        }
      }

      missions.push({
        missionId: row.mission_id, state: row.state, planHash: row.plan_hash,
        currentStatus: snapshot.status,
        tasks: { total: missionKnown, verified: missionVerified },
        planHashMatches: true,
        completing: COMPLETING.includes(snapshot.status),
      });
    }

    const publishedArtifacts = Number(
      this.#sql.countArtifacts.get(this.#scope.tenantId, this.#scope.accountId, projectId).total);

    return {
      project: {
        projectId: String(project.projectId),
        title: typeof project.title === 'string' ? project.title.slice(0, B.maxTitle) : null,
      },
      missions,
      progress: deriveProgress({
        knownTasks: known,
        verifiedTasks: verified,
        incomplete,
        blocked,
        missions: missions.length,
      }),
      delivery: {
        // Delivery is derived from published artifact records only. A COMPLETED
        // mission, or an approved draft, is not delivery.
        state: publishedArtifacts > 0 ? 'DELIVERED' : 'NOT_DELIVERED',
        publishedArtifacts,
      },
      truncated: totalLinks > B.maxLinkedMissions,
    };
  }

  /* ------------------------------------------------------ B. delivery */

  /**
   * Register metadata for an artifact the host has already verified, QA'd and
   * independently approved. This never sends, renders, executes or stores bytes.
   */
  async publishArtifact(input) {
    assertPlainObject(input, 'publishArtifact');
    assertOnlyKeys(input, ['projectId', 'missionId', 'artifactId', 'requestId'], 'publishArtifact');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const missionId = assertIdentifier(input.missionId, 'missionId');
    const artifactId = assertIdentifier(input.artifactId, 'artifactId');
    const requestId = assertIdentifier(input.requestId, 'requestId', B.requestIdMax);

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const linkRow = this.#sql.linkByProjectMission.get(
      this.#scope.tenantId, this.#scope.accountId, projectId, missionId);
    if (linkRow === undefined) {
      fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'this mission is not linked to this project');
    }
    if (linkRow.state !== LINK_STATES.LINKED) {
      fail(WORKSPACE_ERROR_CODES.INVALID_STATE, 'the mission link is not confirmed');
    }

    // Host verification happens outside any transaction.
    const checked = await this.#verifyForRelease(
      projectId, missionId, artifactId, linkRow.plan_hash);

    const payloadHash = sha256([
      ['op', 'publishArtifact'],
      ['tenant', this.#scope.tenantId],
      ['account', this.#scope.accountId],
      ['project', projectId],
      ['mission', missionId],
      ['artifact', artifactId],
    ]);

    return this.#tx(() => {
      const prior = this.#sql.request.get(this.#requestKey(requestId));
      if (prior !== undefined) {
        if (prior.payload_hash !== payloadHash) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'requestId was already used for a different request');
        }
        return JSON.parse(prior.result_json);
      }

      const existing = this.#sql.artifactById.get(
        this.#scope.tenantId, this.#scope.accountId, artifactId);
      if (existing !== undefined) {
        // An artifact ID is immutable. Any differing immutable field needs a
        // new revision under a new artifact ID.
        if (
          existing.content_sha256 !== checked.contentSha256 ||
          existing.plan_hash !== checked.planHash ||
          existing.mission_id !== missionId ||
          existing.project_id !== projectId
        ) {
          fail(
            WORKSPACE_ERROR_CODES.CONFLICT,
            'this artifact is already published with different immutable metadata',
          );
        }
        return {
          artifactId, projectId, missionId,
          contentSha256: existing.content_sha256,
          byteLength: Number(existing.byte_length),
          displayFilename: existing.display_filename,
          mimeType: existing.mime_type,
          publishedAt: Number(existing.published_at),
          replayed: true,
        };
      }

      const now = this.#now();
      this.#sql.insertArtifact.run(
        this.#scope.tenantId, this.#scope.accountId, projectId, missionId, artifactId,
        checked.planHash, checked.contentSha256, checked.byteLength, checked.displayFilename,
        checked.mimeType, checked.releaseActor, checked.storageRef, requestId, now);

      const result = {
        artifactId, projectId, missionId,
        contentSha256: checked.contentSha256,
        byteLength: checked.byteLength,
        displayFilename: checked.displayFilename,
        mimeType: checked.mimeType,
        publishedAt: now,
        replayed: false,
      };
      this.#sql.insertRequest.run(
        this.#requestKey(requestId), 'publishArtifact', payloadHash,
        JSON.stringify(result), now);
      return result;
    });
  }

  /**
   * Published artifacts for one project as safe customer-facing metadata.
   *
   * Never includes `storageRef`, raw content, drafts or another tenant's data.
   * An artifact whose bytes changed or whose approval was withdrawn disappears
   * from `items` and is reported in `unavailable` by ID alone.
   */
  async listProjectArtifacts(input) {
    assertPlainObject(input, 'listProjectArtifacts');
    assertOnlyKeys(input, ['projectId', 'limit', 'cursor'], 'listProjectArtifacts');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const limit = assertLimit(input.limit, B.listDefault, B.listMax, 'limit');
    const after = parseCursor(input.cursor);

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const rows = this.#sql.artifactsForProject.all(
      this.#scope.tenantId, this.#scope.accountId, projectId, after, limit);

    const items = [];
    const unavailable = [];
    for (const row of rows) {
      if (!(await this.#stillReleasable(row))) {
        // Report the ID alone: no filename, no hash, no storage reference.
        unavailable.push(row.artifact_id);
        continue;
      }
      items.push({
        artifactId: row.artifact_id,
        missionId: row.mission_id,
        contentSha256: row.content_sha256,
        byteLength: Number(row.byte_length),
        displayFilename: row.display_filename,
        mimeType: row.mime_type,
        publishedAt: Number(row.published_at),
        downloadAvailable: true,
      });
    }

    return {
      items,
      count: items.length,
      nextCursor: rows.length === limit ? encodeCursor(rows[rows.length - 1].publication_id) : null,
      unavailable,
    };
  }

  /**
   * Host-only download descriptor. Re-checks scope, linkage, the immutable hash
   * and the release evidence every time. The host resolves `storageRef` and
   * serves the bytes after its own final authorization.
   *
   * Never returns a filesystem path.
   */
  async getDownloadDescriptor(input) {
    assertPlainObject(input, 'getDownloadDescriptor');
    assertOnlyKeys(input, ['projectId', 'artifactId'], 'getDownloadDescriptor');

    const projectId = assertIdentifier(input.projectId, 'projectId');
    const artifactId = assertIdentifier(input.artifactId, 'artifactId');

    const project = await this.#requireProject(projectId);
    if (project === null) fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such project');

    const row = this.#sql.artifactById.get(
      this.#scope.tenantId, this.#scope.accountId, artifactId);
    if (row === undefined || row.project_id !== projectId) {
      fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such artifact');
    }
    if (!(await this.#stillReleasable(row))) {
      fail(WORKSPACE_ERROR_CODES.UNAVAILABLE, 'this artifact is no longer available for download');
    }

    return {
      artifactId: row.artifact_id,
      contentSha256: row.content_sha256,
      byteLength: Number(row.byte_length),
      mimeType: row.mime_type,
      // Opaque to the customer; meaningful only to the host storage layer.
      storageRef: row.storage_ref,
    };
  }

  /* -------------------------------------------------------- C. saved */

  /** Save a catalogued resource to this customer's personal workspace. */
  async saveResource(input) {
    assertPlainObject(input, 'saveResource');
    assertOnlyKeys(input, ['kind', 'resourceId', 'requestId'], 'saveResource');

    const kind = assertKind(input.kind);
    const resourceId = assertIdentifier(input.resourceId, 'resourceId');
    const requestId = assertIdentifier(input.requestId, 'requestId', B.requestIdMax);

    // The host resolves the resource against its approved public catalog or this
    // account's own authorized documents. A missing or revoked resource is
    // indistinguishable from a nonexistent one.
    const resolved = await this.#callHost('resolveResource', {
      tenantId: this.#scope.tenantId,
      accountId: this.#scope.accountId,
      kind,
      resourceId,
    });
    if (resolved === null || resolved === undefined || resolved.approved !== true) {
      fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such resource');
    }

    const payloadHash = sha256([
      ['op', 'saveResource'],
      ['tenant', this.#scope.tenantId],
      ['account', this.#scope.accountId],
      ['kind', kind],
      ['resource', resourceId],
    ]);

    return this.#tx(() => {
      const prior = this.#sql.request.get(this.#requestKey(requestId));
      if (prior !== undefined) {
        if (prior.payload_hash !== payloadHash) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'requestId was already used for a different request');
        }
        return JSON.parse(prior.result_json);
      }

      const existing = this.#sql.savedByKindId.get(
        this.#scope.tenantId, this.#scope.accountId, kind, resourceId);

      if (existing !== undefined && existing.state === 'SAVED') {
        const replay = {
          kind, resourceId, state: 'SAVED', version: Number(existing.version), replayed: true,
        };
        this.#sql.insertRequest.run(
          this.#requestKey(requestId), 'saveResource', payloadHash,
          JSON.stringify(replay), this.#now());
        return replay;
      }

      const now = this.#now();
      let version;
      if (existing !== undefined) {
        // Re-saving a removed bookmark revives the same row, so a
        // save/remove/save cycle does not grow the table without bound.
        const revived = this.#sql.reviveSaved.run(
          now, this.#scope.tenantId, this.#scope.accountId, kind, resourceId,
          Number(existing.version));
        if (Number(revived.changes) !== 1) {
          fail(WORKSPACE_ERROR_CODES.STALE_VERSION, 'the saved resource changed while being revived');
        }
        version = Number(existing.version) + 1;
      } else {
        const savedCount = Number(
          this.#sql.countSaved.get(this.#scope.tenantId, this.#scope.accountId).total);
        if (savedCount >= B.maxSavedResources) {
          fail(WORKSPACE_ERROR_CODES.LIMIT, 'this account has reached its saved-resource limit');
        }
        this.#sql.insertSaved.run(
          this.#scope.tenantId, this.#scope.accountId, kind, resourceId, now, now);
        version = 1;
      }

      const result = { kind, resourceId, state: 'SAVED', version, replayed: false };
      this.#sql.insertRequest.run(
        this.#requestKey(requestId), 'saveResource', payloadHash,
        JSON.stringify(result), now);
      return result;
    });
  }

  /**
   * Remove a saved resource from this customer's workspace. The catalogued
   * resource itself is never deleted.
   */
  async removeSavedResource(input) {
    assertPlainObject(input, 'removeSavedResource');
    assertOnlyKeys(input, ['kind', 'resourceId', 'requestId'], 'removeSavedResource');

    const kind = assertKind(input.kind);
    const resourceId = assertIdentifier(input.resourceId, 'resourceId');
    const requestId = assertIdentifier(input.requestId, 'requestId', B.requestIdMax);

    const payloadHash = sha256([
      ['op', 'removeSavedResource'],
      ['tenant', this.#scope.tenantId],
      ['account', this.#scope.accountId],
      ['kind', kind],
      ['resource', resourceId],
    ]);

    return this.#tx(() => {
      const prior = this.#sql.request.get(this.#requestKey(requestId));
      if (prior !== undefined) {
        if (prior.payload_hash !== payloadHash) {
          fail(WORKSPACE_ERROR_CODES.CONFLICT, 'requestId was already used for a different request');
        }
        return JSON.parse(prior.result_json);
      }

      const existing = this.#sql.savedByKindId.get(
        this.#scope.tenantId, this.#scope.accountId, kind, resourceId);
      if (existing === undefined) {
        fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such saved resource');
      }
      if (existing.state === 'REMOVED') {
        const replay = {
          kind, resourceId, state: 'REMOVED', version: Number(existing.version), replayed: true,
        };
        this.#sql.insertRequest.run(
          this.#requestKey(requestId), 'removeSavedResource', payloadHash,
          JSON.stringify(replay), this.#now());
        return replay;
      }

      const now = this.#now();
      const removed = this.#sql.removeSaved.run(
        now, this.#scope.tenantId, this.#scope.accountId, kind, resourceId,
        Number(existing.version));
      if (Number(removed.changes) !== 1) {
        fail(WORKSPACE_ERROR_CODES.STALE_VERSION, 'the saved resource changed while being removed');
      }

      const result = {
        kind, resourceId, state: 'REMOVED', version: Number(existing.version) + 1, replayed: false,
      };
      this.#sql.insertRequest.run(
        this.#requestKey(requestId), 'removeSavedResource', payloadHash,
        JSON.stringify(result), now);
      return result;
    });
  }

  /**
   * This customer's saved resources, optionally filtered by kind.
   *
   * A resource the host can no longer resolve is omitted and listed in
   * `unavailable` by kind and ID, never with its title.
   */
  async listSavedResources(input = {}) {
    assertPlainObject(input, 'listSavedResources');
    assertOnlyKeys(input, ['kind', 'limit', 'cursor'], 'listSavedResources');

    const limit = assertLimit(input.limit, B.listDefault, B.listMax, 'limit');
    const after = parseCursor(input.cursor);
    const kind = input.kind === undefined || input.kind === null ? null : assertKind(input.kind);

    const rows = kind === null
      ? this.#sql.savedAll.all(this.#scope.tenantId, this.#scope.accountId, after, limit)
      : this.#sql.savedByKind.all(
        this.#scope.tenantId, this.#scope.accountId, kind, after, limit);

    const items = [];
    const unavailable = [];
    for (const row of rows) {
      const resolved = await this.#callHost('resolveResource', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        kind: row.kind,
        resourceId: row.resource_id,
      });
      if (resolved === null || resolved === undefined || resolved.approved !== true) {
        unavailable.push({ kind: row.kind, resourceId: row.resource_id });
        continue;
      }
      items.push({
        kind: row.kind,
        resourceId: row.resource_id,
        state: row.state,
        version: Number(row.version),
        savedAt: Number(row.created_at),
        title: typeof resolved.title === 'string' ? resolved.title.slice(0, B.maxTitle) : null,
      });
    }

    return {
      items,
      count: items.length,
      nextCursor: rows.length === limit ? encodeCursor(rows[rows.length - 1].save_id) : null,
      unavailable,
    };
  }

  /**
   * Counts for this customer's own workspace. Personal scope only: never a
   * global or admin metric, and project and mission totals are host-owned.
   */
  async readPersonalSummary() {
    return {
      savedResources: Number(
        this.#sql.countSaved.get(this.#scope.tenantId, this.#scope.accountId).total),
      projects: null,
      missions: null,
      note: 'project and mission totals are host-owned and are not counted here',
    };
  }

  /* --------------------------------------------------------- internals */

  #requestKey(requestId) {
    // Namespaced by scope, so one account cannot probe another's request IDs.
    return `${this.#scope.tenantId}\u0000${this.#scope.accountId}\u0000${requestId}`;
  }

  #now() {
    const value = this.#clock();
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'clock must return non-negative epoch milliseconds');
    }
    return value;
  }

  /** Call a host adapter, tolerating synchronous and asynchronous shapes. */
  async #callHost(name, args) {
    const fn = this.#host[name];
    if (typeof fn !== 'function') {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, `the host does not provide ${name}`);
    }
    return await fn(args);
  }

  /** Fetch and validate an authorized project. A throw means "not available". */
  async #requireProject(projectId) {
    let project;
    try {
      project = await this.#callHost('getProject', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        projectId,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      fail(WORKSPACE_ERROR_CODES.UNAVAILABLE, 'the host could not answer the project lookup', {
        cause: error,
      });
    }

    if (project === null || project === undefined) return null;
    if (typeof project !== 'object' || Array.isArray(project)) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned a malformed project');
    }
    if (String(project.projectId) !== projectId) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned a different project');
    }
    // A project that names a scope must name ours. A project that omits scope
    // fields is trusted as the host's own authorization decision.
    if (project.tenantId !== undefined && project.tenantId !== this.#scope.tenantId) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned a project from another tenant');
    }
    if (project.accountId !== undefined && project.accountId !== this.#scope.accountId) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned a project from another account');
    }
    return project;
  }

  /** Read and validate a mission snapshot, or null when unverifiable. */
  async #readMission(projectId, missionId) {
    let raw;
    try {
      raw = await this.#callHost('readMission', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        projectId,
        missionId,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      return null;
    }
    if (raw === null || raw === undefined) return null;
    return normalizeSnapshot(raw, missionId);
  }

  /**
   * Verify that an artifact satisfies every release condition, using only host
   * supplied metadata. Returns normalized verified metadata or throws.
   */
  async #verifyForRelease(projectId, missionId, artifactId, expectedPlanHash) {
    let artifact;
    try {
      artifact = await this.#callHost('resolveArtifact', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        projectId,
        missionId,
        artifactId,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      fail(WORKSPACE_ERROR_CODES.UNAVAILABLE, 'the host could not verify the artifact', {
        cause: error,
      });
    }

    if (artifact === null || artifact === undefined) {
      fail(WORKSPACE_ERROR_CODES.NOT_FOUND, 'no such artifact');
    }
    if (typeof artifact !== 'object' || Array.isArray(artifact)) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned malformed artifact metadata');
    }
    if (artifact.artifactId !== artifactId) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host returned a different artifact');
    }
    if (artifact.missionId !== missionId) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the artifact belongs to a different mission');
    }
    if (artifact.planHash !== expectedPlanHash) {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED,
        'the artifact was produced under a different plan than the linked mission');
    }
    if (typeof artifact.contentSha256 !== 'string' || !SHA256_HEX.test(artifact.contentSha256)) {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the host did not supply a content hash');
    }
    if (!Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 0) {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the host did not supply a byte length');
    }
    if (typeof artifact.mimeType !== 'string' || artifact.mimeType.length > B.maxMime) {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the host did not supply a valid MIME type');
    }
    if (typeof artifact.storageRef !== 'string' || artifact.storageRef.length === 0) {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the host did not supply a storage reference');
    }
    if (typeof artifact.displayFilename !== 'string') {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the host did not supply a display filename');
    }
    const displayFilename = assertSafeFilename(artifact.displayFilename);
    if (artifact.qaStatus !== 'PASSED') {
      fail(WORKSPACE_ERROR_CODES.NOT_VERIFIED, 'the artifact has not completed required QA');
    }

    const approval = artifact.approval;
    if (approval === null || typeof approval !== 'object' || Array.isArray(approval)) {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED, 'the artifact has no release approval');
    }
    if (approval.approved !== true) {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED, 'the artifact is not approved for release');
    }
    if (approval.contentSha256 !== artifact.contentSha256) {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED,
        'the approval is bound to different content than the artifact now holds');
    }
    if (typeof approval.decisionId !== 'string' || approval.decisionId.length === 0) {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED, 'the approval carries no decision identifier');
    }
    if (typeof approval.authorActor !== 'string' || typeof approval.reviewerActor !== 'string') {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED, 'the approval does not name both author and reviewer');
    }
    if (approval.authorActor === approval.reviewerActor) {
      fail(WORKSPACE_ERROR_CODES.NOT_APPROVED,
        'an independent approval is required: the reviewer is the author');
    }

    // The release actor is authorized by the host, never by the customer.
    let release;
    try {
      release = await this.#callHost('authorizeRelease', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        projectId,
        missionId,
        artifactId,
        contentSha256: artifact.contentSha256,
        planHash: artifact.planHash,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host could not authorize the release', {
        cause: error,
      });
    }
    if (release === null || release === undefined || release.allowed !== true) {
      fail(WORKSPACE_ERROR_CODES.HOST_REJECTED, 'the host denied this release');
    }

    return {
      planHash: artifact.planHash,
      contentSha256: artifact.contentSha256,
      byteLength: artifact.byteLength,
      displayFilename,
      mimeType: artifact.mimeType,
      storageRef: artifact.storageRef,
      releaseActor: typeof release.actor === 'string' && release.actor.length > 0
        ? assertIdentifier(release.actor, 'release actor')
        : this.#scope.accountId,
    };
  }

  /** Re-check a published artifact against the host right now. */
  async #stillReleasable(row) {
    let artifact;
    try {
      artifact = await this.#callHost('resolveArtifact', {
        tenantId: this.#scope.tenantId,
        accountId: this.#scope.accountId,
        projectId: row.project_id,
        missionId: row.mission_id,
        artifactId: row.artifact_id,
      });
    } catch {
      return false;
    }
    if (artifact === null || artifact === undefined || typeof artifact !== 'object') return false;
    if (artifact.contentSha256 !== row.content_sha256) return false;
    if (artifact.planHash !== row.plan_hash) return false;
    if (artifact.qaStatus !== 'PASSED') return false;

    const approval = artifact.approval;
    if (approval === null || typeof approval !== 'object') return false;
    return approval.approved === true && approval.contentSha256 === row.content_sha256;
  }

  /** Run `work` in an immediate transaction. `work` must be synchronous. */
  #tx(work) {
    try {
      this.#db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw mapSqliteError(error);
    }

    let result;
    try {
      result = work();
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // The transaction is already gone; the original error is the useful one.
      }
      throw mapSqliteError(error);
    }

    try {
      this.#db.exec('COMMIT');
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // As above.
      }
      throw mapSqliteError(error);
    }
    return result;
  }
}

/* -------------------------------------------------------------------- init */

function readComponentVersion(db) {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wsx_component_schema'")
    .get();
  if (table === undefined) return null;
  const row = db.prepare('SELECT version FROM wsx_component_schema WHERE component = ?').get(
    COMPONENT_NAME);
  return row === undefined ? null : Number(row.version);
}

/**
 * Create this component's tables, transactionally.
 *
 * Only new namespaced tables and this component's own schema row are created.
 * `PRAGMA user_version`, connection settings, existing tables and unrelated
 * records are never touched.
 */
function initializeSchema(db, clock) {
  const version = readComponentVersion(db);
  if (version === COMPONENT_SCHEMA_VERSION) return;
  if (version !== null) {
    fail(
      WORKSPACE_ERROR_CODES.SCHEMA_VERSION,
      `workspace extension schema version ${version} is not supported; this build speaks ${COMPONENT_SCHEMA_VERSION}`,
    );
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const rechecked = readComponentVersion(db);
    if (rechecked !== null && rechecked !== COMPONENT_SCHEMA_VERSION) {
      fail(
        WORKSPACE_ERROR_CODES.SCHEMA_VERSION,
        `workspace extension schema version ${rechecked} is not supported; this build speaks ${COMPONENT_SCHEMA_VERSION}`,
      );
    }
    for (const statement of SCHEMA) db.exec(statement);
    db.prepare('INSERT INTO wsx_component_schema (component, version, created_at) VALUES (?, ?, ?)')
      .run(COMPONENT_NAME, COMPONENT_SCHEMA_VERSION, clock());
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the useful one.
    }
    throw mapSqliteError(error);
  }
}

/**
 * Attach the workspace extension to a host-opened database.
 *
 * @param {object} options
 * @param {import('node:sqlite').DatabaseSync} options.db host-opened connection; NOT closed here
 * @param {{tenantId: string, accountId: string}} options.scope trusted immutable configuration
 * @param {object} options.host trusted adapter contract, see README
 * @param {() => number} [options.clock] defaults to Date.now
 * @returns {WorkspaceExtensions}
 * @throws {WorkspaceError}
 */
export function attachWorkspaceExtensions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'attachWorkspaceExtensions expects an object');
  }

  const { db, scope, host } = options;
  if (db === null || typeof db !== 'object' || typeof db.prepare !== 'function') {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'db must be an open DatabaseSync connection');
  }
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'scope must be an object');
  }
  const tenantId = assertIdentifier(scope.tenantId, 'scope.tenantId');
  const accountId = assertIdentifier(scope.accountId, 'scope.accountId');

  if (host === null || typeof host !== 'object' || Array.isArray(host)) {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'host must be an adapter object');
  }
  for (const adapter of ['getProject', 'readMission', 'resolveArtifact', 'resolveResource']) {
    if (typeof host[adapter] !== 'function') {
      fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, `host.${adapter} must be a function`);
    }
  }

  const clock = options.clock === undefined ? Date.now : options.clock;
  if (typeof clock !== 'function') {
    fail(WORKSPACE_ERROR_CODES.INVALID_ARGUMENT, 'clock must be a function');
  }

  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  } catch (error) {
    throw mapSqliteError(error);
  }

  initializeSchema(db, clock);

  // Frozen copies: the caller cannot mutate the scope or the adapters after
  // attach, and every later call uses the frozen scope.
  const frozenScope = Object.freeze({ tenantId, accountId });
  const frozenHost = Object.freeze({ ...host });

  return new WorkspaceExtensions(db, frozenScope, frozenHost, clock);
}

export default attachWorkspaceExtensions;
