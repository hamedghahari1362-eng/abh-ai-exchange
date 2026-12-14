# Customer workspace extensions (FREEMILK-DEV-002)

An attachable extension for an existing multi-tenant business-project application.
It closes the missing link between a customer's existing projects, real mission
execution evidence, approved deliverables and that customer's personal saved
resources. It also ships a small, pure helper for validating organization
profiles against a bilingual industry catalog.

**It is not a second application.** The host owns the database connection,
authentication, authorization, the project lifecycle, the actual mission engine,
file storage, rendering and the public resource catalog. This module adds five
namespaced tables in the host's own database and a component schema row.

- **Runtime**: Node.js 22.5 or newer (developed against Node.js 24). ESM only.
- **Dependencies**: none. `node:crypto` and `node:sqlite` only.
- **Tables created**: `wsx_mission_links`, `wsx_link_history`, `wsx_artifacts`,
  `wsx_saved_resources`, `wsx_component_schema`, plus two indexes.
- **Tables never touched**: any existing project, mission, history, auth, profile
  or resource table, `PRAGMA user_version`, and any connection setting other
  than `busy_timeout`.

## Attaching

```js
import { attachWorkspaceExtensions } from './workspace-extensions.mjs';

const workspace = attachWorkspaceExtensions({
  db,     // host-opened DatabaseSync connection; NOT closed by this module
  scope: { tenantId: 'acme', accountId: 'acct-1' },  // trusted, frozen at attach
  host,   // trusted adapter, see "Host adapter contract"
  clock: () => Date.now(),  // optional
});
```

`attach` is **synchronous** and throws `WorkspaceError` on bad configuration or
an unsupported component schema version. A rejected attach leaves the database
usable by the host.

### Component schema versioning

The extension keeps its version in its own table, `wsx_component_schema`, not in
`PRAGMA user_version`. Initialization runs in `BEGIN IMMEDIATE`, creates only its
own tables, and records version `1`.

An unknown version for this component throws `E_SCHEMA_VERSION` **before any DDL
runs**. The extension never drops a table, never rewrites a row and never
"upgrades" state it does not recognise. A row for a *different* component in the
same table is ignored and preserved.

## Host adapter contract

All four are required at attach time; `authorizeRelease` is required only to
publish. Every one is called with the trusted `{tenantId, accountId}` plus IDs
taken from the request. Each must return `null` for anything the calling scope
may not see. **This module never infers ownership from an ID**: a non-null result
is taken as the host's authorization decision, and `null` or a throw is taken as
"not available", never guessed around.

| Adapter | Called with | Must return |
| --- | --- | --- |
| `getProject(scope)` | `{tenantId, accountId, projectId}` | the authorized project `{projectId, title?}` or `null` |
| `readMission(scope)` | `{tenantId, accountId, projectId, missionId}` | a verified snapshot or `null` |
| `resolveArtifact(scope)` | `{..., projectId, missionId, artifactId}` | verified artifact metadata or `null` |
| `resolveResource(scope)` | `{tenantId, accountId, kind, resourceId}` | `{approved: true, title?}` or `null`/`{approved: false}` |
| `authorizeRelease(scope)` | `{..., contentSha256, planHash}` | `{allowed: true, actor}` or `null`/`{allowed: false}` |

Adapters may be synchronous or return Promises. They are **always awaited
before any transaction opens**, so no asynchronous callback ever runs inside an
SQLite transaction. A `getProject` result that names a different tenant or
account than the scope is refused as `E_HOST_REJECTED`.

### `readMission` snapshot shape

```js
{
  missionId: 'mis-1',           // must equal the requested mission
  planHash: '<64 hex chars>',   // the immutable plan hash
  status: 'RUNNING',           // one of the documented statuses
  tasks: [                       // every task, with explicit evidence
    { taskId: 't1', verified: true,  resultHash: '<64 hex>' },
    { taskId: 't2', verified: false },
  ],
}
```

A snapshot that is malformed, names another mission, carries a non-hex plan hash,
carries an unknown status, or omits `tasks` is treated as **no evidence**: the
mission stays `UNKNOWN` rather than being counted.

The **verified-task predicate** is deliberately explicit: a task counts only when
`verified === true` *and* `resultHash` is 64 hex characters. Assigned, pending
and dispatching tasks never count, and a claimed result without a hash is not
evidence.

## API

Every public method is `async` and returns a Promise. That is one rule with no
exceptions, so a caller never has to remember which methods cross the host
boundary. Each rejects with `WorkspaceError` carrying a stable `code`.

Every method rejects **unknown keys** with `E_UNKNOWN_FIELD`. That is deliberate:
a caller cannot supply `tenantId`, `accountId`, `contentSha256`, `qaStatus`,
`approved`, `storageRef` or `clientReady` and believe it took effect.

### `reserveMissionLink({projectId, missionId, requestId})`

Writes a durable `PENDING_LINK` row **before** the host creates or dispatches the
mission. This module never dispatches anything.

Idempotent on `requestId` for an identical payload; a different payload reusing
a `requestId` is `E_CONFLICT`. A mission may belong to only one project in one
authority scope; a second project is `E_CONFLICT`, and reserving an already
reserved mission is also `E_CONFLICT`.

Returns `{missionId, projectId, state, version, planHash: null, status}`.

### `confirmMissionLink({projectId, missionId, requestId, expectedVersion})`

Reads a fresh mission snapshot from the host, then advances `PENDING_LINK →
LINKED` by compare-and-set, persisting the immutable plan hash.

- If the host has **no verifiable snapshot yet**, the link stays `PENDING_LINK`
  and this resolves `{state: 'PENDING_LINK', retriable: true, version}` — not an
  error, so the caller may retry later, including after a restart. This answer is
  deliberately **not cached** against `requestId`, so a retry is genuinely
  re-evaluated once the mission exists.
- A stale `expectedVersion` is `E_STALE_VERSION`; a mission reserved for another
  project is `E_NOT_FOUND`.

**Assignment alone never marks execution complete.** Only the host's snapshot
status can.

### `readMissionLinkHistory({projectId, missionId, limit?, cursor?})`

The extension's own append-only link history, oldest first: `{fromState, toState,
actor, planHash, at}`, page-cursored. This is deliberately separate from the
host's project history, which stays authoritative and untouched.

### `listProjectMissions({projectId, limit?, cursor?})`

Linked missions with the host's **current actual status** (`UNKNOWN` when the
host cannot answer) and whether the current plan hash still matches the linked
one. `truncated` is true when the page was bounded.

### `readProjectWorkspace({projectId})`

The authorized project summary, linked missions, derived progress and delivery
state.

**Progress is conservative.** It is `UNKNOWN` whenever evidence is incomplete —
host unavailable, plan hash changed, or more missions/tasks than the bounded read
allows. Otherwise:

- `0` percent with `IN_PROGRESS` when nothing is verified (never `100`),
- `100` only when every known task has verified evidence **and** no mission is
  blocked, failed or awaiting revision (such a project reports `BLOCKED`, capped
  at 99),
- a task ID appearing in two missions is counted once, and a `SUPERSEDED` mission
  contributes no newly completed work and is reported as `excluded`.

**Delivery is separate from task completion.** `DELIVERED` requires at least one
published artifact record; a `COMPLETED` mission or an approved draft alone is not
delivery.

### `publishArtifact({projectId, missionId, artifactId, requestId})`

Registers metadata for an artifact the host has already verified. It never sends,
renders, executes or stores bytes. Every release condition must hold, checked
through the host adapter:

1. the mission link is `LINKED`;
2. the artifact's plan hash equals the linked plan hash;
3. `contentSha256` is 64 hex characters, `byteLength` a non-negative safe integer;
4. `displayFilename` has no path separator, no drive prefix, no `.`/`..`;
5. `qaStatus === 'PASSED'`;
6. approval is bound to **these exact bytes** (`approval.contentSha256` equals
   the artifact's), names a `decisionId`, and its `reviewerActor` differs from
   its `authorActor`;
7. the host's `authorizeRelease` says yes.

Any failure refuses publication with no mutation (`E_NOT_VERIFIED`,
`E_NOT_APPROVED`, `E_HOST_REJECTED`). An artifact ID is immutable: exact replay
is idempotent and returns `replayed: true`; differing immutable metadata is
`E_CONFLICT` — a new revision needs a new artifact ID.

### `listProjectArtifacts({projectId, limit?, cursor?})`

Published, authorized, safe metadata only: no drafts, no storage reference, no
raw content. An artifact whose bytes changed, or whose approval was withdrawn,
disappears from `items` and is reported in `unavailable` **by ID alone** — its
filename and hash are not leaked.

### `getDownloadDescriptor({projectId, artifactId})`

Host-only. Re-checks scope, linkage, the immutable hash and the release evidence
on every call, and returns `{artifactId, contentSha256, byteLength, mimeType,
storageRef}`. `storageRef` is **opaque**: the host resolves it and serves bytes
only after its own final authorization. This module never returns a filesystem
path. A vanished, modified or withdrawn artifact is `E_UNAVAILABLE`.

In a real server this belongs behind the host's authenticated route: the host
calls it, then binds the bytes and checks permissions again immediately before
serving. **This module does not implement a web server or a download route.**

### Saved resources

- `saveResource({kind, resourceId, requestId})` — kinds are exactly `ARTICLE`,
  `VIDEO`, `PROMPT`, `KPI`, `DOCUMENT`. The host must resolve the resource as
  approved public catalog or this account's own authorized document; no arbitrary
  URL, body copy, external fetch or client-supplied title is accepted. Removing a
  bookmark never deletes the original resource.
- `removeSavedResource({kind, resourceId, requestId})` — marks the bookmark
  removed; the catalogued resource is untouched.
- `listSavedResources({kind?, limit?, cursor?})` — this account's saved items
  only, page-cursored. A resource the host can no longer resolve is omitted and
  listed in `unavailable` by kind and ID, never with its title.
- `readPersonalSummary()` — `{savedResources, projects: null, missions: null,
  note}`. Deliberately personal: project and mission totals are host-owned and
  are **not** counted here, and never a global or admin metric.

Saving is bounded at 500 per account. A save/remove/re-save cycle revives the
same row, so it does not grow the table. Persistence survives close/reopen.

## Errors

Every failure is a `WorkspaceError` with a stable `code`; branch on the code,
never the message.

| Code | Meaning | Retriable |
| --- | --- | --- |
| `E_INVALID_ARGUMENT` | Malformed input, out-of-bounds value, bad cursor. | no |
| `E_UNKNOWN_FIELD` | A key this operation does not own. | no |
| `E_NOT_FOUND` | No such project, mission, artifact or resource for this scope. | no |
| `E_CONFLICT` | Immutable metadata differs, or an ID was reused differently. | no |
| `E_STALE_VERSION` | The row moved since the caller read it. | no — re-read |
| `E_INVALID_STATE` | The transition is not legal from the current state. | no |
| `E_HOST_REJECTED` | The host refused, or answered malformed/foreign. | no |
| `E_PENDING` | The host has not created the mission yet. | **yes** |
| `E_UNAVAILABLE` | The host cannot answer right now. | no |
| `E_NOT_APPROVED` | Approval missing, withdrawn or not independent. | no |
| `E_NOT_VERIFIED` | QA, hashes, filename or plan hash do not verify. | no |
| `E_LIMIT` | A bounded capacity was reached. | no |
| `E_SCHEMA_VERSION` | Written by a different component schema version. | no |
| `E_BUSY` | SQLite could not take the lock in time. | **yes** |
| `E_DATABASE` | Any other SQLite failure. | no |

## Trust boundary

- **No authentication or authorization is implemented here.** `scope` is trusted
  host configuration, frozen at attach. No public method accepts a tenant,
  account, role or actor, so a caller cannot escalate by supplying one. The host
  must have authenticated and authorized the caller before calling anything.
  Nothing in this module is production authorization.
- **Identifiers and metadata are evidence, not instructions.** A mission title, a
  filename or a resource ID is never parsed, evaluated or executed.
- **No filesystem access, no URLs resolved, no network.** `storageRef` is an
  opaque string that is stored and returned; the host resolves it.
- **Raw file paths are never returned or accepted.** `displayFilename` is
  validated metadata, and `storageRef` is never treated as a path.

## Organization profile helper

`organization-profile.mjs` is a pure, stateless helper — no database, no host, no
credentials.

```js
import {
  organizationIndustryCatalog,
  normalizeOrganizationFields,
} from './organization-profile.mjs';

organizationIndustryCatalog();
// → frozen [{id: 'consulting', labels: {en, fa}}, ...] 12 entries

normalizeOrganizationFields({
  name: 'شرکت نمونه',
  industryId: 'technology',
  website: 'https://example.test',
});
// → {name, industryId, website, contactEmail: null, contactPhone: null, description: null}
```

Twelve stable industry IDs with Persian and English labels: `consulting`,
`manufacturing`, `commerce`, `technology`, `finance`, `education`, `health`,
`logistics`, `construction`, `energy`, `hospitality`, `other`.

Rules: surrounding whitespace is trimmed; Unicode is preserved (never folded or
transliterated, so composed and decomposed forms stay distinguishable); absent
optional fields become `null`, never `''`; interior control characters and lone
surrogates are **rejected, not stripped**; unknown and prototype-like fields are
rejected **by name**; a website must be absolute `http`/`https` with no embedded
credentials, and is stored in canonical form without ever being fetched.

The host merges the result into its own existing versioned profile record. This
helper does not write, read or store anything.

## Tests

```bash
node --test deliverables/freemilk-dev-002/*.test.mjs
```

Real disposable SQLite files and `node:test`, with synthetic host adapters. The
host fixtures are **synthetic**: they stand in for an existing application's
project, mission, artifact and resource stores and do not prove that the real
host's own authorization works.

Concurrency is covered twice: two independent `DatabaseSync` connections on the
same file (which tests the compare-and-set predicate, but interleaves in
single-threaded JavaScript rather than truly writing at once), and two separate
Node child processes racing the same transition on a shared wall-clock start
(which is a genuine simultaneous write). See `DELIVERY.md` for what was actually
executed.
