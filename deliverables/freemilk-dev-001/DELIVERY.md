# FREEMILK-DEV-001 — delivery record

Durable review-gated handoff journal. Delivered to `abh-ai-exchange` on branch
`freemilk/dev-001`, under `deliverables/freemilk-dev-001/`.

## What was delivered

| File | Size | Purpose |
| --- | --- | --- |
| `journal.mjs` | 34 237 B | The library. All logic, schema, validation, transactions. |
| `journal.test.mjs` | 42 844 B | 36 acceptance tests on real SQLite files. |
| `README.md` | 13 273 B | API reference, error codes, lifecycle, trust model, runtime assumptions. |
| `DELIVERY.md` | this file | Evidence, decisions, tradeoffs, and the honest gap. |

Base: `main` at `ab3c5a646625fe661e1f44c92c0f4eb897d8c63e`, verified before the
branch was created. Branch `freemilk/dev-001` was created from exactly that
commit. Nothing outside `deliverables/freemilk-dev-001/` was touched, `main` was
not modified, and no pull request was opened.

Delivery head: `9b6c307c3047a06892561da8e4abd927a6358c97`.

### Commit history, including two superseded mistakes

The branch history is not tidy, and the reason is worth recording:

| Commit | What |
| --- | --- |
| `475fd63` | **Mistake, superseded.** A placeholder string was pushed as `journal.mjs` instead of the real file. |
| `0d012c2` | Real `journal.mjs` (34 237 bytes). |
| `7860c84` | Real `journal.test.mjs`. |
| `81c3398` | `README.md`. |
| `e4a7eb2` | `DELIVERY.md`. |
| `b25045c` | **Mistake, superseded.** While correcting one comment, the whole test file was replaced by a two-line fragment, shrinking it from 42 701 to 581 bytes. |
| `9b6c307` | Restored the full test suite with the corrected comment. |

Both mistakes are left visible in the history rather than rewritten away. The
tree at `9b6c307` was verified by listing the directory and reading each file
back from GitHub: `journal.mjs` 34 237 bytes, `journal.test.mjs` 42 844 bytes,
`README.md` 13 273 bytes, and this file. Squash the branch if a clean history is
wanted.

## Test status: NOT RUN

**The test suite was written but never executed.** This session has no shell:
the environment is FreeMilk on iOS, which exposes file, git and GitHub tools but
no command runner. That is a hard limitation, not a choice.

`node --test deliverables/freemilk-dev-001/journal.test.mjs` must be run by the
reviewer or in CI. Until it is, **no claim is made that any test passes.** What
was actually verified by hand is listed under "Static verification" below.

This also means the acceptance matrix is *covered by written tests*, not proven
by observed green output. Treat every "should" in the README as unverified until
the suite runs.

## Acceptance matrix — coverage map

Every row of the required matrix has a test. Test names are exact.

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
| Claim survives restart without reassignment | `a persisted CLAIMED item stays claimed across a restart and is never auto-reassigned` |
| Atomic rollback after refused transition | `a refused transition leaves no partial state behind` |
| Audit order and bounded outputs | `history is ordered, bounded and carries no body or draft text`, `list is newest-first, bounded, and returns summaries instead of bodies` |
| Unicode / instruction-like text as evidence | `Unicode and instruction-like text are stored verbatim as evidence` |
| Prototype-like strings | `kinds are finite and prototype-like names are not special`, `a prototype-like tenant, source or actor is stored and compared literally` |
| Schema version rejection | `an unknown schema version is rejected and never migrated destructively` |
| No stray filesystem writes | `the library performs no filesystem access beyond the configured database` |
| Draft shape bounds | `drafts with unsupported shapes are refused`, `a draft can be a bounded string or a plain structure, and hashes are stable` |
| Clock validation | `the clock is validated and never trusted blindly` |

The competing-process test is a real one: it spawns two Node child processes
that each open the same database and race a `claim` after a shared wall-clock
start time, then asserts exactly one winner and that the stored assignee is that
winner's actor.

## Known coverage gaps

1. **Not executed.** The single largest gap. See above.
2. **No crash-mid-transaction test.** Durable recovery is tested by closing a
   handle and reopening, which exercises committed state, but nothing kills a
   writer partway through a transaction. Proving rollback-after-SIGKILL needs a
   process harness that aborts at a chosen point; the transactional design
   implies it, and `synchronous = FULL` plus WAL is what makes it hold, but this
   suite does not demonstrate it.
3. **`E_BUSY` is mapped but never provoked.** Asserting it requires holding a
   write lock longer than the 5 s busy timeout, which would make the suite slow
   and flaky. The mapping exists and is unit-reachable only by construction.
4. **No NFS / network-filesystem behaviour.** Documented as unsupported; not
   tested, and reasonably untestable here.
5. **Single-node only.** No distributed locking is attempted and none is
   claimed.

## Models actually used

**One model: Claude Opus 5.5, running in Claude Code inside FreeMilk.** No
second model ran. The request asked for an independent adversarial review by a
different model if one was freely available and the app supported switching; no
model switching was exercised in this session, so the adversarial review was
performed by the same model acting deliberately against its own design. The
model name is real; no additional model is claimed.

Static verification actually performed (not test execution):

- Every prepared statement's placeholder count and order was re-read against its
  `.run()` call. One defect was found this way and fixed: the `claim` UPDATE bound
  the timestamp into the `assignee` column because the argument list was missing
  the actor. That bug would have failed the first contested claim test.
- Two syntax defects in the test file were found and fixed by re-reading: an
  unescaped apostrophe inside a single-quoted assertion message, and an assertion
  that called `list({limit: 0})` while expecting it to return an array (it
  throws).
- The `node:sqlite` API surface used here — `DatabaseSync#prepare/exec/close`,
  `StatementSync#run/get/all`, `changes` in the run result, and
  `PRAGMA user_version` returning a single column with no guaranteed name — was
  checked against the Node.js 24 documentation rather than assumed. The `PRAGMA`
  read was consequently made positional, since the column name is not guaranteed.

## Design decisions and tradeoffs

**Derived IDs, not random ones.** The record ID is a truncated SHA-256 of
`(tenant, source, eventId)`. A random ID would force a lookup to detect a
duplicate; a derived one makes the identity visible and makes retries after a
crash land on the same ID. Tradeoff: IDs are not unguessable, so they must never
function as capabilities. Tenant scoping and host authorization are what protect
_data_, and the README says so explicitly.

**Compare-and-set on `version`, not row locks.** Every transition is one
conditional `UPDATE` whose `WHERE` repeats the expected version and state, run
inside `BEGIN IMMEDIATE`. This gives optimistic concurrency with no reader
blocking and no lock held across application logic. Tradeoff: callers must carry
_a version and handle `E_STALE_VERSION`. That is the right cost for a workflow
where re-reading before acting is desirable anyway.

**Two-step recovery instead of a lease.** A `CLAIMED` item never times out,
because a timeout is an implicit reassignment decided by wall-clock skew. Going
`CLAIMED → RECOVERY_REQUIRED → READY` requires two explicit, attributed,
compare-and-set decisions. Tradeoff: an abandoned item needs an operator to act
twice; a lease would self-heal. The requirement explicitly forbids silent
reassignment, so the operator cost is the intended price.

**Version bump on recovery, which is what protects against a zombie worker.**
`recover` increments the version and nulls the assignee. A returning worker
therefore fails on version first and on actor second. This is the single
mechanism that makes the "stale old worker" guarantee true, and it is tested at
three points.

**Audit rows in the same transaction as the state change.** History cannot
disagree with state, even after a crash. Tradeoff: every mutation writes twice.
Acceptable for a handoff log; not for a high-volume queue.

**Canonical JSON for structured drafts, with sorted keys and bounded depth.**
Two callers producing the same logical draft in a different key order must get
the same hash, or the reviewer's hash check becomes a source of false
mismatches. Cycles, class instances, `BigInt`, `NaN` and `Infinity` are rejected
rather than coerced, because a hash that silently normalises is a hash that
approves something the reviewer did not see.

**Synchronous API.** `node:sqlite` is synchronous; wrapping it in promises would
add ceremony without adding concurrency, since only one write can proceed at a
time regardless. All methods are synchronous and the README says so plainly.

**Refusing unknown schema versions before any DDL.** A newer database is never
"upgraded" by an older build. The test asserts the schema version and the column
set are unchanged after a rejection. It deliberately does not assert the file is
byte-identical, because opening the connection applies file-level settings such
as `journal_mode` before migration is attempted.

**Plain object decision lookup.** `Object.prototype.hasOwnProperty.call` guards
the decision table so that `'toString'` or `'__proto__'` as a decision cannot
resolve through the prototype chain. The same care is applied to `kind`.

## Limitations the reviewer should weigh

- **No authorization.** `openJournal` will happily hand out a handle for any
  tenant string, and `actor` is a free-text label. The host must authenticate
  and authorize before every call. This library is a state machine, not a
  security boundary. Nothing in it should be read as production authorization.
- **Append-only is an API property only.** A DBA can rewrite the file.
  Tamper-evidence would need a hash chain with the head stored elsewhere.
- **`node:sqlite` is a release candidate**, experimental in earlier lines, and
  prints an `ExperimentalWarning` on some versions. Pin the Node major if that
  matters.
- **Single writer by design.** WAL gives concurrent readers; writers serialise.
  If throughput becomes the problem, this is the wrong shape of store — but the
  review gate implies a human in the loop, so throughput is unlikely to bind
  first.
