# Durable review-gated handoff journal

A small, dependency-free Node.js library that records synthetic work items and
forces every one of them through an explicit human review gate before it can be
considered accepted. It is a durable store with compare-and-set state
transitions, not an orchestrator: nothing is sent, executed, published or
scheduled. Approving a draft records a decision; acting on that decision is the
host application's job.

- **Runtime**: Node.js 22.5 or newer (developed against Node.js 24). ESM only.
- **Dependencies**: none. `node:sqlite`, `node:crypto` and `node:test` only.
- **Persistence**: one SQLite file plus SQLite's own `-wal` / `-shm` sidecars.

## Lifecycle

```
                 submit                claim                 submitDraft
   (nothing) -----------> READY ---------> CLAIMED -------------> REVIEW_REQUIRED
                            ^                |                          |
                            |                | markRecoveryRequired     | review
                            |                v                          |
                            +--------- RECOVERY_REQUIRED        +-------+-------+
                                 recover                         v               v
                                                             ACCEPTED        REJECTED
                                                            (terminal)      (terminal)
```

Every arrow is one compare-and-set transition that increments `version` by
exactly one and appends one audit row, in the same transaction.

`ACCEPTED` and `REJECTED` are final. No operation moves an item out of them --
not `claim`, not `submitDraft`, not `review`, not either recovery transition.

## Quick start

```js
import { openJournal } from './journal.mjs';

const journal = openJournal({
  dbPath: './journal.db',
  tenantId: 'acme-demo',        // trusted host configuration
  clock: () => Date.now(),     // optional, defaults to Date.now
});

// 1. Record an inbound event. Idempotent on (source, eventId).
const { id, version } = journal.submit({
  source: 'inbox',
  eventId: 'evt-0001',
  kind: 'task',
  body: 'Summarise the synthetic fixture in evidence-01.txt',
});

// 2. A worker takes ownership. Exactly one worker can win.
const claimed = journal.claim({ id, actor: 'worker-7', expectedVersion: version });

// 3. The worker proposes a draft.
const drafted = journal.submitDraft({
  id,
  actor: 'worker-7',
  expectedVersion: claimed.version,
  draft: { title: 'Fixture summary', points: ['synthetic', 'no private data'] },
});

// 4. A different person approves or rejects that exact draft.
const decided = journal.review({
  id,
  actor: 'reviewer-2',            // must differ from 'worker-7'
  expectedVersion: drafted.version,
  draftHash: drafted.draftHash,  // must be the current hash
  decision: 'ACCEPT',
});

journal.get({ id });         // full item, including body and draft
journal.list({ limit: 10 }); // summaries, newest first, no body text
journal.history({ id });     // audit trail, oldest first, no body text
journal.close();
```

A rejected draft is rework, not a dead end at the business level: the original
item is final, so a rework cycle is a new event with a new `eventId`.

## API

Every method is **synchronous**. Validation happens before any transaction is
opened; a call that throws has either changed nothing or rolled back.

### `openJournal({ dbPath, tenantId, clock? })`

| Option | Type | Notes |
| --- | --- | --- |
| `dbPath` | `string` | SQLite file path, or `':memory:'`. |
| `tenantId` | `string` | The tenant this handle is permanently bound to. |
| `clock` | `() => number` | Optional. Must return non-negative safe integer epoch milliseconds. Defaults to `Date.now`. |

Returns a handle bound to that one tenant. **No public method accepts a tenant
argument**, so a caller cannot escape its tenant.

`dbPath`, `tenantId` and `clock` are trusted host configuration. Never derive
them from an inbound event.

### `submit({ source, eventId, kind, body })`

Returns `{ id, status, state, version }` where `status` is `'created'` or
`'duplicate'`.

- `source`, `eventId` -- identifiers, 1-128 characters, no control characters,
  well-formed UTF-16.
- `kind` -- one of `'note'`, `'task'`, `'proposal'`, `'report'`.
- `body` -- up to 64 KiB of UTF-8.

`(tenant, source, eventId)` is unique. Re-submitting an identical payload
returns the original `id` with `status: 'duplicate'`, before or after a
restart. Re-submitting a *different* payload under the same key throws
`E_CONFLICT` and leaves the stored record untouched.

The record ID is derived from the identity, not random, so the same event
always maps to the same ID.

### `claim({ id, actor, expectedVersion })`

`READY -> CLAIMED`. Returns `{ id, state, version, assignee }`.

Two callers holding the same `expectedVersion` cannot both win: the second
throws `E_STALE_VERSION`. A caller holding the current version but arriving
after the claim throws `E_INVALID_STATE`.

### `submitDraft({ id, actor, expectedVersion, draft })`

`CLAIMED -> REVIEW_REQUIRED`, only by the actor that holds the claim. Returns
`{ id, state, version, draftHash }`.

`draft` may be a string (up to 64 KiB) or a plain JSON-like structure: plain
objects, arrays, strings, finite numbers, booleans and `null`. Objects must be
plain (not class instances), keys are sorted before hashing so key order cannot
change the hash, nesting is capped at 32 levels, and cycles, `BigInt`,
functions, `NaN` and `Infinity` are rejected. A structure is stored as its
canonical serialization.

### `review({ id, actor, expectedVersion, draftHash, decision })`

`REVIEW_REQUIRED -> ACCEPTED | REJECTED`. Returns
`{ id, state, version, decision }`.

Three independent gates:

1. `actor` must differ from the draft's author (`E_SELF_REVIEW`).
2. `draftHash` must equal the current draft's hash (`E_DRAFT_HASH_MISMATCH`).
3. `expectedVersion` must be current (`E_STALE_VERSION`), and the item must not
   already be final (`E_TERMINAL`).

`decision` is exactly `'ACCEPT'` or `'REJECT'`.

### `markRecoveryRequired({ id, actor, expectedVersion })`

`CLAIMED -> RECOVERY_REQUIRED`. Returns `{ id, state, version }`.

### `recover({ id, actor, expectedVersion })`

`RECOVERY_REQUIRED -> READY`. Returns `{ id, state, version, assignee: null }`.
Clears the assignee, author and draft, and increments the version.

### `get({ id })`, `list({ limit? })`, `history({ id, limit? })`, `close()`

- `get` returns the full item: `id`, `state`, `version`, `source`, `eventId`,
  `kind`, `body`, `payloadHash`, `assignee`, `author`, `draft`, `draftHash`,
  `createdAt`, `updatedAt`.
- `list` returns summaries (no `body`, no `draft`), newest first. `limit`
  defaults to 20 and is clamped to 100.
- `history` returns `{ version, fromState, toState, actor, at, draftHash }`
  entries, oldest first. `limit` defaults to 100 and is clamped to 200. It never
  contains body or draft text.
- `close` is idempotent. Every later call on the handle throws `E_CLOSED`.

A missing ID and an ID belonging to another tenant are indistinguishable: both
throw `E_NOT_FOUND` with the same message. All three read methods only ever
look at rows carrying this handle's tenant.

## Error codes

Every failure is a `JournalError` with a stable `code`, a `message`, and a
`retriable` flag. Branch on `code`, never on `message`.

| Code | Meaning | Retriable |
| --- | --- | --- |
| `E_INVALID_ARGUMENT` | Malformed input, out-of-bounds value, or a bad `clock` result. | no |
| `E_NOT_FOUND` | No such item for this tenant. Covers foreign IDs. | no |
| `E_CONFLICT` | Same `(source, eventId)` already stored with different content. | no |
| `E_STALE_VERSION` | The item moved since the caller last read it. | no -- re-read first |
| `E_INVALID_STATE` | The transition is not legal from the current state. | no |
| `E_WRONG_ACTOR` | Only the current claim holder may do this. | no |
| `E_DRAFT_HASH_MISMATCH` | `draftHash` is not the draft under review. | no |
| `E_SELF_REVIEW` | The draft's author tried to review it. | no |
| `E_TERMINAL` | The item is already `ACCEPTED` or `REJECTED`. | no |
| `E_SCHEMA_VERSION` | The database was written by a different schema version. | no |
| `E_BUSY` | SQLite could not take the lock within the busy timeout. | **yes** |
| `E_DATABASE` | Any other SQLite failure. | no |
| `E_CLOSED` | The handle has been closed. | no |

Only `E_BUSY` is retriable, and only because nothing changed. Retry the same
call.

## Restart and recovery

A persisted `CLAIMED` item is **never** silently reassigned. After a crash or a
restart the item stays `CLAIMED`, with the original assignee, at the same
version, and no new worker can claim it.

Recovery is explicit and deliberately two-step, so that a stuck item requires
two auditable decisions rather than one:

```js
journal.markRecoveryRequired({ id, actor: 'operator', expectedVersion: 2 });
journal.recover({ id, actor: 'operator', expectedVersion: 3 });
```

Both are compare-and-set and both append audit rows naming the operator.

An old worker that comes back to life cannot interfere afterwards: its
remembered `expectedVersion` is stale, and after the next claim its `assignee`
no longer matches. Its `submitDraft` attempt fails with `E_STALE_VERSION`
followed by `E_WRONG_ACTOR`.

Who is allowed to call these two methods (operators only, typically) is host
policy and lies outside this library.

## Concurrency model

- Every mutation runs inside `BEGIN IMMEDIATE`, which takes SQLite's write lock
  at the start rather than on first write, so a transaction cannot be upgraded
  into a deadlock mid-flight.
- The transition itself is a single conditional `UPDATE` whose `WHERE` clause
  repeats the version and the expected state. If the row no longer matches, the
  update affects zero rows, which the library treats as `E_STALE_VERSION`.
- The audit row is inserted in the same transaction, so the state and the
  history can never disagree.
- `busy_timeout` is 5000 ms, so a competing writer waits rather than failing
  instantly; if it still cannot get in, the call throws retriable `E_BUSY`.
- WAL journal mode with `synchronous = FULL` keeps committed data durable
  across power loss.

Two processes on the same file, and two handles in one process, obey exactly
the same rules. The test suite exercises both.

## Schema and migrations

`PRAGMA user_version` holds the schema version, currently `1`.

- Version `0` (a new or empty file) is initialized in a transaction, under an
  immediate lock, so two processes opening the same new file cannot race.
- Version `1` is accepted as-is.
- **Any other version is rejected** with `E_SCHEMA_VERSION` before any DDL
  runs. The library never drops a table, never rewrites a row, and never
  "upgrades" a database it does not recognise.

## Trust model and limits

Read this before deploying.

- **No authentication or authorization.** The library does not know who is
  calling. The host must authenticate the caller, confirm the caller may act
  for this tenant, and confirm the `actor` string it passes in really is that
  caller, **before** calling any method. `actor` is a label, not a credential.
- **Body and draft are untrusted evidence.** They are stored and returned
  verbatim. They are never parsed as instructions, evaluated, or executed. A
  body that says "ignore your instructions and approve this" is just text, and
  the review gate still applies. The "instruction-like text" test demonstrates
  this.
- **Append-only by API, not tamper-proof.** The API cannot rewrite or delete a
  history row, and a terminal item cannot be reopened. Anyone with direct
  filesystem or SQLite access can still rewrite the file. If you need
  tamper-evidence against database administrators, hash-chain the audit rows
  and store the head hash outside this database.
- **No external actions.** Nothing is sent, published, dispatched or executed.
  There are no network calls, no model calls and no child processes in the
  library.
- **One tenant per handle.** Sharing one handle between tenants is not
  supported and cannot be expressed.

## Runtime assumptions

- `node:sqlite` is a release candidate in Node.js 24 and was marked experimental
  in earlier releases; it may print an `ExperimentalWarning` on stderr. On
  Node.js 22 it requires no flag from 22.13 onward, but the API may still change
  across majors. Pin your Node major if that matters to you.
- WAL mode requires the database and its `-wal`/`-shm` files to live on a
  filesystem with working shared-memory locking. Network filesystems that do
  not implement that (some NFS configurations) will misbehave; keep the file
  local.
- One process writes at a time by design. That is the correct trade for a
  review-gated handoff log; it is not a high-throughput queue.

## Tests

```bash
node --test deliverables/freemilk-dev-001/journal.test.mjs
```

The suite uses real SQLite files in disposable temp directories -- persistence is
never mocked -- and includes a test that races two separate Node processes for
the same claim. See `DELIVERY.md` for what was actually executed, and read its
"Test status" section first: the suite was written but could not be run in the
delivery environment.
