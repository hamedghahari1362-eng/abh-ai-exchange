# FREEMILK-DEV-001 -- delivery record

Durable review-gated handoff journal. Delivered to `abh-ai-exchange` on branch
`freemilk/dev-001`, under `deliverables/freemilk-dev-001/`.

## Test status: NOT RUN

**The test suite was written but never executed.** This delivery environment has
no shell: it exposes file, git and GitHub tools but no command runner, on iOS.
That is a hard limitation, not a choice.

```bash
node --test deliverables/freemilk-dev-001/journal.test.mjs
```

must be run by the reviewer or in CI. Until it is, **no claim is made that any
test passes.** The acceptance matrix is *covered by written tests*, not proven
by observed green output. Treat every "should" in the README as unverified until
the suite runs.

## Base and delivery

- Base verified before branching: `main` at
  `ab3c5a646625fe661e1f44c92c0f4eb897d8c63e`.
- Branch `freemilk/dev-001` created from exactly that commit.
- Only `deliverables/freemilk-dev-001/` was written. `main` was not modified, no
  other repository was touched, no workflow or setting was changed.
- No pull request was opened, as instructed; the reviewer handles that.

## What was delivered

| File | Purpose |
| --- | --- |
| `journal.mjs` | The library: schema, validation, transactions, all transitions. |
| `journal.test.mjs` | 36 acceptance tests on real SQLite files. |
| `README.md` | API reference, error codes, lifecycle, trust model, runtime assumptions. |
| `DELIVERY.md` | This file: evidence, decisions, tradeoffs, and the gaps. |

## Acceptance matrix -- coverage map

| Requirement | Test |
| --- | --- |
| Valid workflow | `valid workflow reaches ACCEPTED with a strictly increasing version trail` |
| Exact duplicate after close/reopen | `the exact same payload is a duplicate, before and after reopening the database` |
| Different-body conflict | `a changed payload for the same key is a conflict and never overwrites the original` |
| Same event ID across tenants / sources | `the same event ID under different tenants or different sources is a different item` |
| Tenant-isolated get/list/history | `get, list and history are tenant-bound and leak nothing across tenants` |
| Malformed input / bounds | `malformed input is refused with E_INVALID_ARGUMENT and changes nothing` |
| Two independent connections competing | `two independent connections cannot both win the same claim` |
| Two competing **separate processes** | `two separate processes competing for one claim: exactly one wins` |
| Stale version | `a stale expected version is refused and changes nothing` |
| Wrong worker | `only the claiming actor may submit the draft` |
| Self-review | `the author cannot review their own draft` |
| Wrong draft hash | `a wrong draft hash is refused` |
| Rejected / accepted terminal states | `REJECT is terminal and records the decision without touching the draft`, `an accepted item can never be re-claimed, re-drafted or re-reviewed` |
| Duplicate approval via replay | `replaying a review cannot produce a second approval` |
| Explicit recovery across reopen | `explicit recovery across a reopen moves CLAIMED to RECOVERY_REQUIRED to READY` |
| Stale old worker after recovery | `the stale old worker cannot act after recovery` |
| Claim survives restart, never reassigned | `a persisted CLAIMED item stays claimed across a restart and is never auto-reassigned` |
| Atomic rollback after refused transition | `a refused transition leaves no partial state behind` |
| Audit order and bounded outputs | `history is ordered, bounded and carries no body or draft text`, `list is newest-first, bounded, and returns summaries instead of bodies` |
| Unicode / instruction-like text as evidence | `Unicode and instruction-like text are stored verbatim as evidence` |
| Prototype-like strings | `kinds are finite and prototype-like names are not special`, `a prototype-like tenant, source or actor is stored and compared literally` |
| Schema version rejection | `an unknown schema version is rejected and never migrated destructively` |
| No stray filesystem writes | `the library performs no filesystem access beyond the configured database` |
| Draft shape bounds | `drafts with unsupported shapes are refused`, `a draft can be a bounded string or a plain structure, and hashes are stable` |
| Clock validation | `the clock is validated and never trusted blindly` |

The competing-process test spawns two Node children that each open the same
database and race a `claim` against a shared wall-clock start time, then asserts
exactly one winner and that the stored assignee is that winner's actor.

## Known coverage gaps

1. **Not executed.** The largest gap. See above.
2. **No crash-mid-transaction test.** Durable recovery is exercised by closing a
   handle and reopening, which proves committed state survives, but nothing
   kills a writer partway through a transaction. Proving rollback-after-SIGKILL
   needs a harness that aborts at a chosen point. The design implies it and
   `synchronous = FULL` plus WAL is what makes it hold, but this suite does not
   demonstrate it.
3. **`E_BUSY` is mapped but never provoked.** Asserting it means holding a
   write lock past the 5 s busy timeout, which would make the suite slow and
   flaky. The mapping exists and is reachable only by construction here.
4. **No network-filesystem behaviour.** Documented as unsupported, not tested.
5. **Single-node only.** No distributed locking is attempted and none claimed.

## Models actually used

**One model: Claude Opus 5.5, running in Claude Code inside FreeMilk.** No second
model ran. The task asked for an independent adversarial review by a different
model if one was freely available and the app supported switching; no model
switching was exercised, so the adversarial review was performed by the same
model deliberately against its own design. The model name is real; no additional
model is claimed.

### Static verification actually performed (not test execution)

- Every prepared statement's placeholder count and order was re-read against its
  `.run()` call. One real defect was found this way and fixed: the `claim`
  UPDATE bound the timestamp into the `assignee` column because the argument
  list omitted the actor. That bug would have failed the first contested-claim
  test.
- Two syntax defects in the test file were found and fixed by re-reading: an
  unescaped apostrophe inside a single-quoted assertion message, and an
  assertion that called `list({limit: 0})` while expecting an array rather than
  a thrown `E_INVALID_ARGUMENT`.
- Two test-harness defects were found and fixed: a `t.after` callback closed a
  journal that the shared harness already closed (throwing during teardown), and
  the cross-process child script crashed instead of reporting an open-time
  failure, which would have produced an unhelpful JSON parse error in the
  parent.
- The `node:sqlite` API surface used here -- `DatabaseSync#prepare/exec/close`,
  `StatementSync#run/get/all`, `changes` in the run result, and
  `PRAGMA user_version` returning a single column with no guaranteed name -- was
  checked against the Node.js 24 documentation rather than assumed. The
  `PRAGMA` read was consequently made positional.

None of this substitutes for running the suite.

## Design decisions and tradeoffs

**Derived IDs, not random ones.** The record ID is a truncated SHA-256 of
`(tenant, source, eventId)`. A random ID would force a lookup to detect a
duplicate; a derived one makes the identity visible and makes a retry after a
crash land on the same ID. Tradeoff: IDs are not unguessable, so they must never
function as capabilities. Tenant scoping plus host authorization are what
protect data, and the README says so explicitly.

**Compare-and-set on `version`, not row locks.** Every transition is one
conditional `UPDATE` whose `WHERE` repeats the expected version and state, run
inside `BEGIN IMMEDIATE`. This gives optimistic concurrency with no reader
blocking and no lock held across application logic. Tradeoff: callers carry a
version and must handle `E_STALE_VERSION`. That is the right cost for a workflow
where re-reading before acting is desirable anyway.

**Two-step recovery instead of a lease.** A `CLAIMED` item never times out,
because a timeout is an implicit reassignment decided by wall-clock skew. Going
`CLAIMED -> RECOVERY_REQUIRED -> READY` requires two explicit, attributed,
compare-and-set decisions. Tradeoff: an abandoned item needs an operator to act
twice; a lease would self-heal. The requirement explicitly forbids silent
reassignment, so the operator cost is the intended price.

**Version bump on recovery is what protects against a zombie worker.** `recover`
increments the version and nulls the assignee. A returning worker therefore fails
on version first and on actor second. This is the single mechanism that makes
the "stale old worker" guarantee true, and it is tested at three points.

**Audit rows in the same transaction as the state change.** History cannot
disagree with state, even after a crash. Tradeoff: every mutation writes twice.
Acceptable for a handoff log; not for a high-volume queue.

**Canonical JSON for structured drafts, with sorted keys and bounded depth.**
Two callers producing the same logical draft in a different key order must get
the same hash, or the reviewer's hash check becomes a source of false mismatches.
Cycles, class instances, `BigInt`, `NaN` and `Infinity` are rejected rather than
coerced, because a hash that silently normalises is a hash that approves
something the reviewer did not see.

**Synchronous API.** `node:sqlite` is synchronous; wrapping it in promises would
add ceremony without adding concurrency, since only one write proceeds at a time
regardless. All methods are synchronous and the README says so plainly.

**Refusing unknown schema versions before any DDL.** A newer database is never
"upgraded" by an older build. The test asserts the file is unchanged after a
rejection: same `user_version`, same columns.

**Plain-object decision lookup.** `Object.prototype.hasOwnProperty.call` guards
the decision table so that `'toString'` or `'__proto__'` as a decision cannot
resolve through the prototype chain. The same care is applied to `kind`.

## Limitations the reviewer should weigh

- **No authorization.** `openJournal` hands out a handle for any tenant string,
  and `actor` is a free-text label. The host must authenticate and authorize
  before every call. This library is a state machine, not a security boundary.
  Nothing in it should be read as production authorization.
- **Append-only is an API property only.** A DBA can rewrite the file.
  Tamper-evidence would need a hash chain with the head stored elsewhere.
- **`node:sqlite` is a release candidate**, experimental in earlier lines, and
  prints an `ExperimentalWarning` on some versions. Pin the Node major if that
  matters.
- **Single writer by design.** WAL gives concurrent readers; writers serialise.
  If throughput becomes the problem, this is the wrong shape of store -- but a
  human review gate implies human latency, so throughput is unlikely to bind
  first.
