/**
 * FREEMILK-DEV-002 — acceptance tests for the workspace extensions.
 *
 * Real SQLite files in disposable temp directories and Node's built-in test
 * runner. Persistence is never mocked.
 *
 * The HOST adapters below are synthetic fixtures standing in for an existing
 * application's project store, mission engine, artifact store and resource
 * catalog. They do not prove the real host's authorization works.
 *
 * Run with: node --test deliverables/freemilk-dev-002/*.test.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  COMPONENT_SCHEMA_VERSION,
  LINK_STATES,
  RESOURCE_KINDS,
  WORKSPACE_ERROR_CODES,
  WorkspaceError,
  attachWorkspaceExtensions,
} from './workspace-extensions.mjs';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const ACCOUNT_A = 'account-a';
const ACCOUNT_B = 'account-b';
const FIXED_NOW = 1_700_000_000_000;

const hash = (seed) => {
  let out = '';
  for (let i = 0; i < 64; i += 1) {
    out += '0123456789abcdef'[(seed.charCodeAt(i % seed.length) + i) % 16];
  }
  return out;
};
const PLAN_HASH = hash('plan-a');

/* ---------------------------------------------------------------- helpers */

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'freemilk-dev-002-'));
  const dbPath = join(dir, 'host.db');
  const opened = [];

  const openDb = () => {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    opened.push(db);
    return db;
  };

  t.after(() => {
    for (const db of opened) {
      try {
        db.close();
      } catch {
        // Already closed by the test.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, dbPath, openDb };
}

function makeHost(overrides = {}) {
  const projects = new Map();
  const missions = new Map();
  const artifacts = new Map();
  const resources = new Map();
  const key = (sc, ...rest) => [sc.tenantId, sc.accountId, ...rest].join('/');

  const host = {
    getProject(sc) {
      return projects.get(key(sc, sc.projectId)) ?? null;
    },
    readMission(sc) {
      return missions.get(key(sc, sc.missionId)) ?? null;
    },
    resolveArtifact(sc) {
      return artifacts.get(key(sc, sc.artifactId)) ?? null;
    },
    resolveResource(sc) {
      return resources.get(key(sc, sc.kind, sc.resourceId)) ?? null;
    },
    authorizeRelease(sc) {
      return { allowed: true, actor: sc.accountId };
    },
    addProject(sc, project = {}) {
      projects.set(key(sc, sc.projectId), {
        projectId: sc.projectId,
        tenantId: sc.tenantId,
        accountId: sc.accountId,
        title: 'Synthetic project',
        ...project,
      });
    },
    addMission(sc, snapshot) {
      missions.set(key(sc, sc.missionId), { missionId: sc.missionId, ...snapshot });
    },
    addArtifact(sc, artifact) {
      artifacts.set(key(sc, sc.artifactId), { artifactId: sc.artifactId, ...artifact });
    },
    addResource(sc, resource = { approved: true, title: 'Synthetic resource' }) {
      resources.set(key(sc, sc.kind, sc.resourceId), resource);
    },
    revokeResource(sc) {
      resources.delete(key(sc, sc.kind, sc.resourceId));
    },
    _maps: { projects, missions, artifacts, resources },
  };

  return Object.assign(host, overrides);
}

function verifiedArtifact(sc, contentHash, planHash = PLAN_HASH) {
  return {
    missionId: sc.missionId,
    planHash,
    contentSha256: contentHash,
    byteLength: 1234,
    displayFilename: 'report.pdf',
    mimeType: 'application/pdf',
    storageRef: 's3://bucket/key-synthetic',
    qaStatus: 'PASSED',
    approval: {
      approved: true,
      contentSha256: contentHash,
      decisionId: 'decision-1',
      authorActor: 'author-1',
      reviewerActor: 'reviewer-1',
    },
  };
}

const verifiedTask = (taskId) => ({ taskId, verified: true, resultHash: hash(`result-${taskId}`) });
const unverifiedTask = (taskId) => ({ taskId, verified: false });
const scope = (tenantId = TENANT_A, accountId = ACCOUNT_A) => ({ tenantId, accountId });

async function rejectsWith(fn, code) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof WorkspaceError, `expected a WorkspaceError, got: ${error}`);
    assert.equal(error.code, code, `expected ${code}, got ${error.code} (${error.message})`);
    return error;
  }
  assert.fail(`expected the call to reject with ${code}, but it resolved`);
}

function attach(db, host, sc = scope(), options = {}) {
  return attachWorkspaceExtensions({
    db,
    scope: sc,
    host,
    clock: options.clock ?? (() => FIXED_NOW),
  });
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
}

function readUserVersion(db) {
  return Number(Object.values(db.prepare('PRAGMA user_version').get())[0]);
}

function seedHostSchema(db) {
  db.exec(`
    CREATE TABLE projects (
      project_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL, title TEXT NOT NULL);
    CREATE TABLE project_history (
      history_id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL, note TEXT NOT NULL);
    CREATE TABLE missions (mission_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL);
  `);
  db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(
    'proj-existing', TENANT_A, ACCOUNT_A, 'Existing project');
  db.prepare('INSERT INTO project_history (project_id, note) VALUES (?, ?)').run(
    'proj-existing', 'host-owned history row');
  db.exec('PRAGMA user_version = 7');
}

async function link(ext, projectId, missionId) {
  const reserved = await ext.reserveMissionLink({
    projectId, missionId, requestId: `res-${projectId}-${missionId}`,
  });
  return ext.confirmMissionLink({
    projectId, missionId,
    requestId: `con-${projectId}-${missionId}`,
    expectedVersion: reserved.version,
  });
}

/* ---------------------------------------------- 1. schema and host state */

test('attaching leaves the host schema, user_version and data untouched', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  seedHostSchema(db);

  const beforeTables = tableNames(db);
  const beforeUserVersion = readUserVersion(db);
  const beforeProjects = db.prepare('SELECT * FROM projects ORDER BY project_id').all();
  const beforeHistory = db.prepare('SELECT * FROM project_history ORDER BY history_id').all();

  attach(db, makeHost());

  assert.deepEqual(tableNames(db).filter((n) => !n.startsWith('wsx_')), beforeTables);
  assert.equal(readUserVersion(db), beforeUserVersion, 'PRAGMA user_version must not change');
  assert.deepEqual(db.prepare('SELECT * FROM projects ORDER BY project_id').all(), beforeProjects);
  assert.deepEqual(
    db.prepare('SELECT * FROM project_history ORDER BY history_id').all(),
    beforeHistory,
    'host history must not be rewritten',
  );

  assert.deepEqual(tableNames(db).filter((n) => n.startsWith('wsx_')).sort(), [
    'wsx_artifacts', 'wsx_component_schema', 'wsx_link_history',
    'wsx_mission_links', 'wsx_requests', 'wsx_saved_resources',
  ]);
  const version = db
    .prepare('SELECT version FROM wsx_component_schema WHERE component = ?').get('workspace');
  assert.equal(Number(version.version), COMPONENT_SCHEMA_VERSION);
});

test('an unknown component schema version is rejected and never migrated', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  db.exec('CREATE TABLE wsx_component_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO wsx_component_schema VALUES (?, ?, ?)').run('workspace', 99, FIXED_NOW);
  db.prepare('INSERT INTO wsx_component_schema VALUES (?, ?, ?)').run('other-component', 3, FIXED_NOW);

  assert.throws(
    () => attach(db, makeHost()),
    (error) => error instanceof WorkspaceError && error.code === WORKSPACE_ERROR_CODES.SCHEMA_VERSION,
  );

  const version = db.prepare('SELECT version FROM wsx_component_schema WHERE component = ?').get('workspace');
  assert.equal(Number(version.version), 99);
  const other = db.prepare('SELECT version FROM wsx_component_schema WHERE component = ?').get('other-component');
  assert.equal(Number(other.version), 3, 'another component row must be preserved');
  assert.ok(!tableNames(db).includes('wsx_mission_links'), 'no tables on rejection');
});

test('a rejected attach does not close the host connection', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  db.exec('CREATE TABLE wsx_component_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO wsx_component_schema VALUES (?, ?, ?)').run('workspace', 42, FIXED_NOW);

  assert.throws(() => attach(db, makeHost()));
  assert.doesNotThrow(() => db.prepare('SELECT COUNT(*) AS n FROM wsx_component_schema').get());
});

test('the extension does not close the host database', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  attach(db, makeHost());
  assert.doesNotThrow(() => db.prepare('SELECT 1 AS one').get());
});

test('attaching twice on the same database is idempotent', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  attach(db, host);
  attach(db, host);
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_component_schema').get().n),
    1,
  );
});

/* ---------------------------------------------- 2. scope and isolation */

test('the same project ID under two tenants and two accounts stays separate', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  const scopes = [scope(TENANT_A, ACCOUNT_A), scope(TENANT_B, ACCOUNT_A), scope(TENANT_A, ACCOUNT_B)];

  for (const sc of scopes) {
    host.addProject({ ...sc, projectId: 'proj-shared' });
    const ext = attach(db, host, sc);
    await ext.reserveMissionLink({
      projectId: 'proj-shared', missionId: 'mis-shared', requestId: 'req-1',
    });
  }

  const rows = db.prepare('SELECT tenant_id, account_id FROM wsx_mission_links').all();
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => `${r.tenant_id}/${r.account_id}`).sort(),
    ['tenant-a/account-a', 'tenant-a/account-b', 'tenant-b/account-a'],
  );
});

test('a foreign project or mission ID is indistinguishable from a missing one', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(TENANT_B, ACCOUNT_A), projectId: 'proj-foreign' });
  const ext = attach(db, host, scope(TENANT_A, ACCOUNT_A));

  const foreign = await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-foreign', missionId: 'm', requestId: 'r1' }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
  const missing = await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-missing', missionId: 'm', requestId: 'r2' }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
  assert.equal(foreign.message, missing.message, 'foreign and missing must look identical');
});

test('a host that returns a project from another scope is refused', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost({
    getProject: () => ({
      projectId: 'proj-1', tenantId: TENANT_B, accountId: ACCOUNT_A, title: 'leaked',
    }),
  });
  const ext = attach(db, host);

  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'm', requestId: 'r' }),
    WORKSPACE_ERROR_CODES.HOST_REJECTED,
  );
});

test('a customer cannot override the scope or supply trusted metadata', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  await rejectsWith(
    () => ext.reserveMissionLink({
      projectId: 'proj-1', missionId: 'm', requestId: 'r', tenantId: TENANT_B,
    }),
    WORKSPACE_ERROR_CODES.UNKNOWN_FIELD,
  );
  await rejectsWith(
    () => ext.reserveMissionLink({
      projectId: 'proj-1', missionId: 'm', requestId: 'r', accountId: ACCOUNT_B,
    }),
    WORKSPACE_ERROR_CODES.UNKNOWN_FIELD,
  );

  for (const field of ['contentSha256', 'qaStatus', 'approved', 'storageRef', 'clientReady']) {
    await rejectsWith(
      () => ext.publishArtifact({
        projectId: 'proj-1', missionId: 'm', artifactId: 'a', requestId: 'r', [field]: 'x',
      }),
      WORKSPACE_ERROR_CODES.UNKNOWN_FIELD,
    );
  }
});

/* ---------------------------------------- 3. reserve / confirm protocol */

test('reserve then confirm links a mission and records its plan hash', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING',
    tasks: [verifiedTask('t1'), unverifiedTask('t2')],
  });
  const ext = attach(db, host);

  const reserved = await ext.reserveMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1',
  });
  assert.equal(reserved.state, LINK_STATES.PENDING);
  assert.equal(reserved.version, 1);
  assert.equal(reserved.planHash, null, 'a reservation must not invent a plan hash');

  const confirmed = await ext.confirmMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-2', expectedVersion: 1,
  });
  assert.equal(confirmed.state, LINK_STATES.LINKED);
  assert.equal(confirmed.version, 2);
  assert.equal(confirmed.planHash, PLAN_HASH);
  assert.equal(confirmed.status, 'RUNNING');

  const history = await ext.readMissionLinkHistory({ projectId: 'proj-1', missionId: 'mis-1' });
  assert.deepEqual(
    history.items.map((e) => [e.fromState, e.toState]),
    [['ABSENT', 'PENDING_LINK'], ['PENDING_LINK', 'LINKED']],
  );
});

test('reserving the same request twice is an idempotent exact replay', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  const input = { projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' };
  const first = await ext.reserveMissionLink(input);
  const second = await ext.reserveMissionLink(input);
  assert.deepEqual(second, first);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_mission_links').get().n), 1);
});

test('a different payload reusing a requestId is a conflict', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  await ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' });
  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-2', requestId: 'req-1' }),
    WORKSPACE_ERROR_CODES.CONFLICT,
  );
});

test('a mission cannot silently belong to a second project in the same scope', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addProject({ ...scope(), projectId: 'proj-2' });
  const ext = attach(db, host);

  await ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' });
  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-2', missionId: 'mis-1', requestId: 'req-2' }),
    WORKSPACE_ERROR_CODES.CONFLICT,
  );
  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-3' }),
    WORKSPACE_ERROR_CODES.CONFLICT,
  );
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_mission_links').get().n), 1);
});

/**
 * The critical regression: a pending confirmation must NOT be cached under
 * requestId, or every later retry would return "still pending" forever and the
 * link could never be confirmed once the host produced the mission.
 */
test('an interrupted confirmation stays pending and can be retried after restart', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  await ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' });

  const pending = await ext.confirmMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-2', expectedVersion: 1,
  });
  assert.equal(pending.state, LINK_STATES.PENDING);
  assert.equal(pending.retriable, true);
  assert.equal(pending.version, 1, 'a pending confirmation must not advance the version');

  db.close();
  const reopened = openDb();

  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [verifiedTask('t1')],
  });
  const ext2 = attach(reopened, host);
  const confirmed = await ext2.confirmMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-2', expectedVersion: 1,
  });
  assert.equal(confirmed.state, LINK_STATES.LINKED, 'the retry must confirm once the mission exists');
  assert.equal(confirmed.planHash, PLAN_HASH);
});

test('a stale expectedVersion is refused', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING', tasks: [],
  });
  const ext = attach(db, host);
  await ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' });

  for (const wrong of [0, 2, 9]) {
    await rejectsWith(
      () => ext.confirmMissionLink({
        projectId: 'proj-1', missionId: 'mis-1', requestId: `req-v${wrong}`, expectedVersion: wrong,
      }),
      WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
    );
  }
  await rejectsWith(
    () => ext.confirmMissionLink({
      projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-stale', expectedVersion: 2,
    }),
    WORKSPACE_ERROR_CODES.STALE_VERSION,
  );
});

test('confirming a mission reserved for another project is refused', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addProject({ ...scope(), projectId: 'proj-2' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING', tasks: [],
  });
  const ext = attach(db, host);
  await ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'req-1' });

  await rejectsWith(
    () => ext.confirmMissionLink({
      projectId: 'proj-2', missionId: 'mis-1', requestId: 'req-2', expectedVersion: 1,
    }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
});

test('a malformed mission snapshot is not evidence', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const malformed = [
    { missionId: 'mis-other', planHash: PLAN_HASH, status: 'RUNNING', tasks: [] },
    { missionId: 'mis-1', planHash: 'not-a-hash', status: 'RUNNING', tasks: [] },
    { missionId: 'mis-1', planHash: PLAN_HASH, status: 'NOT_A_STATUS', tasks: [] },
    { missionId: 'mis-1', planHash: PLAN_HASH, status: 'RUNNING' },
    { missionId: 'mis-1', planHash: PLAN_HASH, status: 'RUNNING', tasks: [{ taskId: 't1' }] },
  ];

  for (const [index, snapshot] of malformed.entries()) {
    const host = makeHost();
    host.addProject({ ...scope(), projectId: 'proj-1' });
    host.addMission({ ...scope(), missionId: 'mis-1' }, snapshot);
    const ext = attach(db, host);
    const reserved = await ext.reserveMissionLink({
      projectId: 'proj-1', missionId: 'mis-1', requestId: `r-${index}`,
    });
    const pending = await ext.confirmMissionLink({
      projectId: 'proj-1', missionId: 'mis-1', requestId: `c-${index}`,
      expectedVersion: reserved.version,
    });
    assert.equal(pending.state, LINK_STATES.PENDING, `snapshot ${index} must not be evidence`);
    assert.equal(pending.planHash, null);
  }
});

/* ---------------------------------------------------- 4. progress */

test('progress counts only verified task evidence and never fakes 100', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING',
    tasks: [verifiedTask('t1'), verifiedTask('t2'), unverifiedTask('t3'), unverifiedTask('t4')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(ws.progress.knownTasks, 4);
  assert.equal(ws.progress.verifiedTasks, 2);
  assert.equal(ws.progress.percent, 50);
  assert.equal(ws.progress.state, 'IN_PROGRESS');
  assert.equal(ws.delivery.state, 'NOT_DELIVERED', 'task completion is not delivery');
});

test('a project with no linked missions reports unknown, not zero percent', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(ws.progress.state, 'UNKNOWN');
  assert.equal(ws.progress.percent, null);
  assert.deepEqual(ws.missions, []);
});

test('an unavailable host makes progress unknown rather than optimistic', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  let alive = true;
  const host = makeHost({
    getProject: (sc) => ({ projectId: sc.projectId, title: 'Synthetic project' }),
    readMission: () => {
      if (!alive) throw new Error('mission engine unreachable');
      return { missionId: 'mis-1', planHash: PLAN_HASH, status: 'COMPLETED', tasks: [verifiedTask('t1')] };
    },
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const healthy = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(healthy.progress.percent, 100);

  alive = false;
  const degraded = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(degraded.progress.state, 'UNKNOWN');
  assert.equal(degraded.progress.percent, null);
  assert.equal(degraded.missions[0].currentStatus, 'UNKNOWN');
});

test('a re-planned mission is not counted as evidence', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [verifiedTask('t1'), verifiedTask('t2')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const before = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(before.progress.percent, 100);

  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: hash('a-different-plan'), status: 'COMPLETED',
    tasks: [verifiedTask('t1'), verifiedTask('t2')],
  });

  const after = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(after.missions[0].planHashMatches, false);
  assert.equal(after.progress.state, 'UNKNOWN');
  assert.equal(after.progress.percent, null);
});

test('a blocked mission is reported as blocked, not as progress', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'BLOCKED', tasks: [verifiedTask('t1'), unverifiedTask('t2')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(ws.missions[0].currentStatus, 'BLOCKED');
  assert.equal(ws.progress.state, 'BLOCKED');
  assert.ok(ws.progress.percent <= 99, 'a blocked mission never reads as complete');
});

test('a superseded mission contributes no newly completed work', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-old' }, {
    planHash: PLAN_HASH, status: 'SUPERSEDED', tasks: [verifiedTask('t1')],
  });
  host.addMission({ ...scope(), missionId: 'mis-new' }, {
    planHash: hash('plan-b'), status: 'COMPLETED', tasks: [verifiedTask('t1'), verifiedTask('t2')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-old');
  await link(ext, 'proj-1', 'mis-new');

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  const superseded = ws.missions.find((m) => m.missionId === 'mis-old');
  assert.equal(superseded.excluded, true);
  assert.equal(superseded.tasks.total, 0);
  assert.equal(ws.progress.knownTasks, 2, 'the duplicated task ID counts once');
  assert.equal(ws.progress.verifiedTasks, 2);
});

test('the same task ID in two missions is counted only once', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING',
    tasks: [verifiedTask('shared'), unverifiedTask('other')],
  });
  host.addMission({ ...scope(), missionId: 'mis-2' }, {
    planHash: hash('plan-c'), status: 'RUNNING',
    tasks: [verifiedTask('shared'), verifiedTask('third')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');
  await link(ext, 'proj-1', 'mis-2');

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(ws.progress.knownTasks, 3, 'three unique task IDs, not four');
  assert.equal(ws.progress.verifiedTasks, 2);
});

/* ------------------------------------------------------ 5. delivery */

test('a fully verified, approved artifact publishes and becomes deliverable', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [verifiedTask('t1')],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const contentHash = hash('content-1');
  host.addArtifact({ ...scope(), artifactId: 'art-1' }, verifiedArtifact({ missionId: 'mis-1' }, contentHash));

  const published = await ext.publishArtifact({
    projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
  });
  assert.equal(published.contentSha256, contentHash);
  assert.equal(published.replayed, false);

  const ws = await ext.readProjectWorkspace({ projectId: 'proj-1' });
  assert.equal(ws.delivery.state, 'DELIVERED');
  assert.equal(ws.delivery.publishedArtifacts, 1);
});

test('publication is idempotent and never duplicates a record', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const contentHash = hash('content-2');
  host.addArtifact({ ...scope(), artifactId: 'art-1' }, verifiedArtifact({ missionId: 'mis-1' }, contentHash));

  const input = { projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1' };
  const first = await ext.publishArtifact(input);
  const replay = await ext.publishArtifact(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.contentSha256, first.contentSha256);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_artifacts').get().n), 1);

  const again = await ext.publishArtifact({ ...input, requestId: 'pub-2' });
  assert.equal(again.replayed, true);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_artifacts').get().n), 1);
});

test('publication is refused without QA, approval or with same-author review', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const contentHash = hash('content-3');
  const base = verifiedArtifact({ missionId: 'mis-1' }, contentHash);
  const cases = [
    [{ ...base, qaStatus: 'FAILED' }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
    [{ ...base, qaStatus: 'PENDING' }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
    [{ ...base, approval: null }, WORKSPACE_ERROR_CODES.NOT_APPROVED],
    [{ ...base, approval: { ...base.approval, approved: false } }, WORKSPACE_ERROR_CODES.NOT_APPROVED],
    [{ ...base, approval: { ...base.approval, contentSha256: hash('other') } }, WORKSPACE_ERROR_CODES.NOT_APPROVED],
    [{ ...base, approval: { ...base.approval, reviewerActor: 'author-1' } }, WORKSPACE_ERROR_CODES.NOT_APPROVED],
    [{ ...base, planHash: hash('stale-plan') }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
    [{ ...base, contentSha256: 'not-a-hash' }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
    [{ ...base, storageRef: '' }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
    [{ ...base, displayFilename: '../../etc/passwd' }, WORKSPACE_ERROR_CODES.NOT_VERIFIED],
  ];

  for (const [artifact, code] of cases) {
    host.addArtifact({ ...scope(), artifactId: 'art-1' }, artifact);
    await rejectsWith(
      () => ext.publishArtifact({
        projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1',
        requestId: `pub-${Math.random().toString(36).slice(2)}`,
      }),
      code,
    );
  }

  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_artifacts').get().n),
    0,
    'a refused publication must not write a record',
  );
});

test('a host that denies release refuses publication', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost({ authorizeRelease: () => ({ allowed: false }) });
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');
  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, hash('content-4')));

  await rejectsWith(
    () => ext.publishArtifact({
      projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
    }),
    WORKSPACE_ERROR_CODES.HOST_REJECTED,
  );
});

test('a host without a release adapter denies publication by default', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  delete host.authorizeRelease;
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');
  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, hash('content-5')));

  await rejectsWith(
    () => ext.publishArtifact({
      projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
    }),
    WORKSPACE_ERROR_CODES.HOST_REJECTED,
  );
});

test('the customer artifact list never leaks storage references or raw content', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');
  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, hash('content-6')));
  await ext.publishArtifact({
    projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
  });

  const listed = await ext.listProjectArtifacts({ projectId: 'proj-1' });
  assert.equal(listed.count, 1);
  const serialized = JSON.stringify(listed);
  assert.ok(!serialized.includes('s3://'), 'the list must not leak a storage reference');
  assert.ok(!serialized.includes('storageRef'), 'the list must not expose the field at all');
  assert.deepEqual(Object.keys(listed.items[0]).sort(), [
    'artifactId', 'byteLength', 'contentSha256', 'displayFilename', 'downloadAvailable',
    'mimeType', 'missionId', 'publishedAt',
  ]);
});

test('a changed or revoked artifact is unavailable and leaks no metadata', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');

  const contentHash = hash('content-7');
  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, contentHash));
  await ext.publishArtifact({
    projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
  });

  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, hash('content-changed')));

  const listed = await ext.listProjectArtifacts({ projectId: 'proj-1' });
  assert.equal(listed.count, 0);
  assert.deepEqual(listed.unavailable, ['art-1']);
  assert.ok(!JSON.stringify(listed).includes('report.pdf'), 'no filename for an unavailable artifact');

  await rejectsWith(
    () => ext.getDownloadDescriptor({ projectId: 'proj-1', artifactId: 'art-1' }),
    WORKSPACE_ERROR_CODES.UNAVAILABLE,
  );

  host.addArtifact({ ...scope(), artifactId: 'art-1' }, {
    ...verifiedArtifact({ missionId: 'mis-1' }, contentHash), approval: null,
  });
  await rejectsWith(
    () => ext.getDownloadDescriptor({ projectId: 'proj-1', artifactId: 'art-1' }),
    WORKSPACE_ERROR_CODES.UNAVAILABLE,
  );
});

test('a download descriptor re-checks authorization and returns no path', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'COMPLETED', tasks: [],
  });
  const ext = attach(db, host);
  await link(ext, 'proj-1', 'mis-1');
  host.addArtifact({ ...scope(), artifactId: 'art-1' },
    verifiedArtifact({ missionId: 'mis-1' }, hash('content-8')));
  await ext.publishArtifact({
    projectId: 'proj-1', missionId: 'mis-1', artifactId: 'art-1', requestId: 'pub-1',
  });

  const descriptor = await ext.getDownloadDescriptor({ projectId: 'proj-1', artifactId: 'art-1' });
  assert.equal(descriptor.storageRef, 's3://bucket/key-synthetic');
  assert.ok(!descriptor.storageRef.startsWith('/'), 'a descriptor must not be a filesystem path');
  assert.match(descriptor.contentSha256, /^[0-9a-f]{64}$/);

  const otherExt = attach(db, makeHost(), scope(TENANT_A, ACCOUNT_B));
  await rejectsWith(
    () => otherExt.getDownloadDescriptor({ projectId: 'proj-1', artifactId: 'art-1' }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
});

/* ------------------------------------------------ 6. saved resources */

test('a saved resource round-trips, persists across reopen and re-saves', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addResource({ ...scope(), kind: 'ARTICLE', resourceId: 'res-1' });
  const ext = attach(db, host);

  const saved = await ext.saveResource({ kind: 'ARTICLE', resourceId: 'res-1', requestId: 's-1' });
  assert.equal(saved.state, 'SAVED');

  const replay = await ext.saveResource({ kind: 'ARTICLE', resourceId: 'res-1', requestId: 's-1' });
  assert.equal(replay.replayed, true);

  db.close();
  const reopened = openDb();
  const ext2 = attach(reopened, host);
  const listed = await ext2.listSavedResources({});
  assert.equal(listed.count, 1);
  assert.equal(listed.items[0].resourceId, 'res-1');
  assert.equal(listed.items[0].title, 'Synthetic resource');

  const removed = await ext2.removeSavedResource({
    kind: 'ARTICLE', resourceId: 'res-1', requestId: 's-2',
  });
  assert.equal(removed.state, 'REMOVED');
  assert.equal((await ext2.listSavedResources({})).count, 0);

  assert.ok(
    host._maps.resources.has(`${TENANT_A}/${ACCOUNT_A}/ARTICLE/res-1`),
    'removing a bookmark must never delete the catalogued resource',
  );

  const resaved = await ext2.saveResource({ kind: 'ARTICLE', resourceId: 'res-1', requestId: 's-3' });
  assert.equal(resaved.state, 'SAVED');
  assert.equal(resaved.version, 3, 'revival increments the same row rather than inserting');
  assert.equal(Number(reopened.prepare('SELECT COUNT(*) AS n FROM wsx_saved_resources').get().n), 1);
});

test('saved resources are isolated per tenant and account', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addResource({ ...scope(TENANT_A, ACCOUNT_A), kind: 'VIDEO', resourceId: 'res-1' });
  host.addResource({ ...scope(TENANT_B, ACCOUNT_A), kind: 'VIDEO', resourceId: 'res-1' });

  const a = attach(db, host, scope(TENANT_A, ACCOUNT_A));
  const b = attach(db, host, scope(TENANT_B, ACCOUNT_A));
  await a.saveResource({ kind: 'VIDEO', resourceId: 'res-1', requestId: 's-1' });

  assert.equal((await a.listSavedResources({})).count, 1);
  assert.equal((await b.listSavedResources({})).count, 0, 'another tenant sees nothing');
});

test('a missing, revoked or unknown-kind resource cannot be saved', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addResource({ ...scope(), kind: 'KPI', resourceId: 'res-1' });
  const ext = attach(db, host);

  await rejectsWith(
    () => ext.saveResource({ kind: 'KPI', resourceId: 'res-missing', requestId: 's-1' }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
  await rejectsWith(
    () => ext.saveResource({ kind: 'UNKNOWN', resourceId: 'res-1', requestId: 's-2' }),
    WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
  );
  await rejectsWith(
    () => ext.saveResource({ kind: 'kpi', resourceId: 'res-1', requestId: 's-3' }),
    WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
  );

  await ext.saveResource({ kind: 'KPI', resourceId: 'res-1', requestId: 's-4' });
  host.revokeResource({ ...scope(), kind: 'KPI', resourceId: 'res-1' });
  const listed = await ext.listSavedResources({});
  assert.equal(listed.count, 0);
  assert.deepEqual(listed.unavailable, [{ kind: 'KPI', resourceId: 'res-1' }]);
  assert.ok(!JSON.stringify(listed).includes('Synthetic resource'));
});

test('saved resources paginate deterministically and honour limits', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  const ext = attach(db, host);

  for (let i = 0; i < 12; i += 1) {
    const kind = RESOURCE_KINDS[i % RESOURCE_KINDS.length];
    host.addResource({ ...scope(), kind, resourceId: `res-${i}` });
    await ext.saveResource({ kind, resourceId: `res-${i}`, requestId: `s-${i}` });
  }

  const page1 = await ext.listSavedResources({ limit: 5 });
  assert.equal(page1.count, 5);
  assert.ok(page1.nextCursor);

  const page2 = await ext.listSavedResources({ limit: 5, cursor: page1.nextCursor });
  assert.equal(page2.count, 5);
  assert.ok(page2.nextCursor);

  const ids1 = page1.items.map((i) => i.resourceId);
  const ids2 = page2.items.map((i) => i.resourceId);
  assert.equal(ids1.filter((id) => ids2.includes(id)).length, 0, 'pages must not overlap');

  const filtered = await ext.listSavedResources({ kind: 'ARTICLE', limit: 2 });
  assert.ok(filtered.items.every((item) => item.kind === 'ARTICLE'));

  await rejectsWith(
    () => ext.listSavedResources({ limit: 0 }),
    WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
  );
  await rejectsWith(
    () => ext.listSavedResources({ cursor: 'not-a-cursor' }),
    WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
  );
});

test('saved-resource capacity is bounded', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  const ext = attach(db, host);

  const insert = db.prepare(
    `INSERT INTO wsx_saved_resources (tenant_id, account_id, kind, resource_id, state, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'SAVED', 1, ?, ?)`,
  );
  for (let i = 0; i < 500; i += 1) {
    insert.run(TENANT_A, ACCOUNT_A, 'ARTICLE', `bulk-${i}`, FIXED_NOW, FIXED_NOW);
  }

  host.addResource({ ...scope(), kind: 'ARTICLE', resourceId: 'one-too-many' });
  await rejectsWith(
    () => ext.saveResource({ kind: 'ARTICLE', resourceId: 'one-too-many', requestId: 'over' }),
    WORKSPACE_ERROR_CODES.LIMIT,
  );
});

test('the personal summary exposes only this customer counts', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addResource({ ...scope(TENANT_A, ACCOUNT_A), kind: 'ARTICLE', resourceId: 'mine' });
  host.addResource({ ...scope(TENANT_B, ACCOUNT_A), kind: 'ARTICLE', resourceId: 'theirs' });

  const mine = attach(db, host, scope(TENANT_A, ACCOUNT_A));
  const theirs = attach(db, host, scope(TENANT_B, ACCOUNT_A));
  await mine.saveResource({ kind: 'ARTICLE', resourceId: 'mine', requestId: 's-1' });
  await theirs.saveResource({ kind: 'ARTICLE', resourceId: 'theirs', requestId: 's-1' });

  const summary = await mine.readPersonalSummary();
  assert.equal(summary.savedResources, 1);
  assert.equal(summary.projects, null, 'project totals are host-owned');
});

/* ---------------------------------------------- 7. atomicity and NUL */

test('a transaction is rolled back when a write fails mid-transaction', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  const countLinks = () => Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_mission_links').get().n);
  const countHistory = () => Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_link_history').get().n);

  // Fail the SECOND write inside the transaction, after the link row has
  // already been inserted. Without rollback the link row would survive.
  db.exec(`
    CREATE TRIGGER wsx_inject_failure
    BEFORE INSERT ON wsx_link_history
    BEGIN
      SELECT RAISE(ABORT, 'injected mid-transaction failure');
    END;
  `);

  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj-1', missionId: 'mis-1', requestId: 'r' }),
    WORKSPACE_ERROR_CODES.DATABASE,
  );
  assert.equal(countLinks(), 0, 'the link row must have been rolled back');
  assert.equal(countHistory(), 0);

  db.exec('DROP TRIGGER wsx_inject_failure');
  const ok = await ext.reserveMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'r2',
  });
  assert.equal(ok.state, LINK_STATES.PENDING);
  assert.equal(countLinks(), 1);
  assert.equal(countHistory(), 1, 'state and audit must agree');
});

test('embedded NUL in an identifier is rejected, not silently truncated', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  for (const projectId of ['proj\u00001', 'proj\u0000', '\u0000proj-1']) {
    await rejectsWith(
      () => ext.reserveMissionLink({ projectId, missionId: 'mis-1', requestId: 'r' }),
      WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
    );
  }

  // A project ID that is a PREFIX of a real one must not resolve.
  await rejectsWith(
    () => ext.reserveMissionLink({ projectId: 'proj', missionId: 'mis-1', requestId: 'r' }),
    WORKSPACE_ERROR_CODES.NOT_FOUND,
  );
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_mission_links').get().n), 0);
});

/* -------------------------------------------------- 8. concurrency */

/**
 * Two independent SQLite connections on the same file, same expectedVersion.
 *
 * NOTE ON WHAT THIS PROVES: JavaScript is single-threaded, so these two awaits
 * interleave at the host call and then run their transactions one after the
 * other. This is a real test of the compare-and-set predicate (the loser must
 * observe a moved row), but it does NOT prove SQLite locking under a genuinely
 * simultaneous write. The cross-process test below does.
 */
test('two connections cannot both confirm the same link', async (t) => {
  const { openDb } = harness(t);
  const setup = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING', tasks: [verifiedTask('t1')],
  });

  const seed = attach(setup, host);
  const reserved = await seed.reserveMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'seed',
  });

  const connA = openDb();
  const connB = openDb();
  assert.notEqual(connA, connB, 'the two connections must be distinct objects');
  const extA = attach(connA, host);
  const extB = attach(connB, host);

  const results = await Promise.allSettled([
    extA.confirmMissionLink({
      projectId: 'proj-1', missionId: 'mis-1', requestId: 'confirm-a',
      expectedVersion: reserved.version,
    }),
    extB.confirmMissionLink({
      projectId: 'proj-1', missionId: 'mis-1', requestId: 'confirm-b',
      expectedVersion: reserved.version,
    }),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(
    fulfilled.length, 1,
    `exactly one must advance the link; got ${results
      .map((r) => (r.status === 'fulfilled' ? `ok:${r.value.version}` : `err:${r.reason.code}`))
      .join(', ')}`,
  );
  assert.equal(rejected.length, 1);
  assert.ok(
    [
      WORKSPACE_ERROR_CODES.STALE_VERSION,
      WORKSPACE_ERROR_CODES.INVALID_STATE,
      WORKSPACE_ERROR_CODES.BUSY,
      WORKSPACE_ERROR_CODES.CONFLICT,
    ].includes(rejected[0].reason.code),
    `the loser must fail with a documented code, got ${rejected[0].reason.code}`,
  );

  const stored = setup
    .prepare('SELECT state, version FROM wsx_mission_links WHERE tenant_id = ? AND mission_id = ?')
    .get(TENANT_A, 'mis-1');
  assert.equal(stored.state, LINK_STATES.LINKED);
  assert.equal(Number(stored.version), reserved.version + 1, 'exactly one increment');
});

/**
 * The same race across two real operating-system processes, so the write is
 * genuinely simultaneous rather than merely interleaved.
 */
test('two separate processes racing to confirm the same link: one wins', async (t) => {
  const { dir, dbPath, openDb } = harness(t);
  const setup = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  host.addMission({ ...scope(), missionId: 'mis-1' }, {
    planHash: PLAN_HASH, status: 'RUNNING', tasks: [verifiedTask('t1')],
  });
  const seed = attach(setup, host);
  const reserved = await seed.reserveMissionLink({
    projectId: 'proj-1', missionId: 'mis-1', requestId: 'seed',
  });
  setup.close();

  const scriptPath = join(dir, 'confirm-worker.mjs');
  writeFileSync(
    scriptPath,
    `import { DatabaseSync } from 'node:sqlite';
import { attachWorkspaceExtensions } from ${JSON.stringify(new URL('./workspace-extensions.mjs', import.meta.url).href)};

const [dbPath, actor, startAt] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');

const host = {
  getProject: (sc) => ({ projectId: sc.projectId, title: 'Synthetic project' }),
  readMission: (sc) => ({
    missionId: sc.missionId,
    planHash: ${JSON.stringify(PLAN_HASH)},
    status: 'RUNNING',
    tasks: [{ taskId: 't1', verified: true, resultHash: ${JSON.stringify(hash('result-t1'))} }],
  }),
  resolveArtifact: () => null,
  resolveResource: () => null,
  authorizeRelease: (sc) => ({ allowed: true, actor: sc.accountId }),
};

let out;
try {
  const ext = attachWorkspaceExtensions({
    db,
    scope: { tenantId: ${JSON.stringify(TENANT_A)}, accountId: ${JSON.stringify(ACCOUNT_A)} },
    host,
  });
  while (Date.now() < Number(startAt)) {
    // Spin so both processes reach the transition together.
  }
  const result = await ext.confirmMissionLink({
    projectId: 'proj-1',
    missionId: 'mis-1',
    requestId: 'confirm-' + actor,
    expectedVersion: ${reserved.version},
  });
  out = { ok: result.state === 'LINKED', phase: 'confirm', state: result.state };
} catch (error) {
  out = { ok: false, phase: 'confirm', code: error.code, message: error.message };
} finally {
  db.close();
}
process.stdout.write(JSON.stringify(out));
`,
    'utf8',
  );

  const startAt = Date.now() + 500;
  const [a, b] = await Promise.all([
    runNode([scriptPath, dbPath, 'process-A', String(startAt)], dir),
    runNode([scriptPath, dbPath, 'process-B', String(startAt)], dir),
  ]);

  const outcomes = [a, b];
  const winners = outcomes.filter((o) => o.ok === true);
  assert.equal(
    winners.length, 1,
    `exactly one process must confirm the link; got ${JSON.stringify(outcomes)}`,
  );

  const check = openDb();
  const stored = check
    .prepare('SELECT state, version, plan_hash FROM wsx_mission_links WHERE tenant_id = ? AND mission_id = ?')
    .get(TENANT_A, 'mis-1');
  assert.equal(stored.state, LINK_STATES.LINKED);
  assert.equal(Number(stored.version), reserved.version + 1, 'exactly one increment');
  assert.equal(stored.plan_hash, PLAN_HASH);
});

function runNode(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`worker produced no JSON. stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

/* ------------------------------------------------- 9. input bounds */

test('malformed input is rejected and changes nothing', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();
  const host = makeHost();
  host.addProject({ ...scope(), projectId: 'proj-1' });
  const ext = attach(db, host);

  const invalid = [
    null,
    undefined,
    'a string',
    42,
    [],
    { projectId: 'proj-1', missionId: 'm', requestId: '' },
    { projectId: 'proj-1', missionId: 'm', requestId: 'r'.repeat(129) },
    { projectId: '', missionId: 'm', requestId: 'r' },
    { projectId: 'a'.repeat(129), missionId: 'm', requestId: 'r' },
    { projectId: 'proj-1', missionId: 7, requestId: 'r' },
    { projectId: 'proj\n1', missionId: 'm', requestId: 'r' },
    { projectId: 'proj-1', missionId: 'm', requestId: 'r', extra: true },
  ];

  for (const input of invalid) {
    await rejectsWith(
      () => ext.reserveMissionLink(input),
      input === null ? WORKSPACE_ERROR_CODES.INVALID_ARGUMENT : WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
    );
  }
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM wsx_mission_links').get().n), 0);
});

test('attaching rejects an incomplete or malformed configuration', async (t) => {
  const { openDb } = harness(t);
  const db = openDb();

  assert.throws(
    () => attachWorkspaceExtensions(undefined),
    (e) => e instanceof WorkspaceError && e.code === WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
  );
  assert.throws(
    () => attachWorkspaceExtensions({ scope: scope(), host: makeHost() }),
    (e) => e instanceof WorkspaceError,
  );
  assert.throws(
    () => attachWorkspaceExtensions({ db, host: makeHost() }),
    (e) => e instanceof WorkspaceError,
  );
  assert.throws(
    () => attachWorkspaceExtensions({ db, scope: scope() }),
    (e) => e instanceof WorkspaceError,
  );
  // A missing required adapter.
  for (const adapter of ['getProject', 'readMission', 'resolveArtifact', 'resolveResource']) {
    const host = makeHost();
    delete host[adapter];
    assert.throws(
      () => attach(db, host),
      (e) => e instanceof WorkspaceError && e.code === WORKSPACE_ERROR_CODES.INVALID_ARGUMENT,
      `a host without ${adapter} must be refused`,
    );
  }
});
