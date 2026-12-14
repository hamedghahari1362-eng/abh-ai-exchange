# FREEMILK-DEV-002 — delivery record

Customer workspace extensions. Delivered to `abh-ai-exchange` on branch
`freemilk/dev-002`, under `deliverables/freemilk-dev-002/`.

## Test status: NOT RUN

**The test suites were written but never executed.** This environment is FreeMilk
on iOS: it exposes file, git and GitHub tools but no shell and no command
runner. That is a hard limitation, not a choice.

```bash
node --test deliverables/freemilk-dev-002/*.test.mjs
```

must be run by the reviewer or in CI. Until it is, **no claim is made that any
test passes.** The acceptance matrix is *covered by written tests*, not proven by
observed green output.

Because nothing could be executed, the implementation was verified by reading it
against its own tests. That review found real defects, listed below.

## What was delivered

| File | Purpose |
| --- | --- |
| `workspace-extensions.mjs` | The attachable extension: schema, linking, delivery, saved resources. |
| `workspace-extensions.test.mjs` | Acceptance tests on real disposable SQLite files, including two-process contention. |
| `organization-profile.mjs` | Pure validation + bilingual industry catalog helper. |
| `organization-profile.test.mjs` | Unit tests for the helper. |
| `README.md` | API, adapter contract, error codes, trust boundary. |
| `DELIVERY.md` | This file. |

Base verified before branching: `main` at `ab3c5a646625fe661e1f44c92c0f4eb897d8c63e`.
Branch `freemilk/dev-002` created from exactly that commit. Nothing outside
`deliverables/freemilk-dev-002/` was written, `main` was not modified, no pull
request was created, no other repository was accessed.

## Scope discipline

The extension is attachable, not a second application. It creates five namespaced
tables (`wsx_mission_links`, `wsx_link_history`, `wsx_artifacts`,
`wsx_saved_resources`, `wsx_component_schema`) and two indexes, in the host's own
database. It does **not** create a project, mission, auth or user table, and it
does **not** change `PRAGMA user_version`. A test asserts the host's existing
tables, its unrelated rows and its `user_version` are all unchanged after attach.

Authentication, authorization, the project lifecycle, the mission engine, file
storage, rendering and the public resource catalog remain the host's. The host
adapter contract is documented precisely in the README.

## Defects found by reviewing the implementation against its own tests

These are real defects that would have failed the suite, or worse, passed it while
being wrong. They were fixed before delivery:

1. **A stale cached answer would have deadlocked linking.** `confirmMissionLink`
   originally cached its "host has no snapshot yet" result under `requestId`. Every
   later retry would then be answered from that cache, returning "still pending"
   forever, even after the host had produced the mission, so the link could never
   be confirmed. Fixed: only a *successful* confirmation is recorded against
   `requestId`; a pending answer is returned but not cached. The test closes and
   reopens the database, creates the mission, retries the same `requestId`, and
   asserts it now links.
2. **The email pattern accepted `user@example..test`.** The original pattern
   allowed empty domain labels and a bare hostname with no TLD, so a malformed
   address would be stored in a customer profile where the host's own mailer would
   later reject it. Replaced with a dot-separated-label pattern.
3. **The phone pattern rejected ordinary formatting.** `(020) 7946-0000` is a
   normal way to write a number, and the original pattern refused it. The pattern
   now allows a leading `(` and requires the value to end in a digit, which also
   rejects extension syntax and trailing operators.
4. **The rollback test did not test rollback.** It made the clock throw on its
   second call, but `reserveMissionLink` calls the clock exactly once, so it would
   never have thrown mid-transaction. Replaced with an injected SQLite trigger
   that aborts the *second* write inside the transaction, after the link row is
   already inserted — a genuine mid-transaction failure. Without rollback the link
   row would survive, so the assertion is real.
5. **Dead prepared statements.** Three statements were prepared and never used.
   Removed, and `readMissionLinkHistory` was added to read the history table the
   issue requires.
6. **The README claimed "three separate connections" for concurrency** when only
   one was used. Corrected to describe what the tests actually do.

## Honest coverage gaps

1. **Not executed.** The largest gap. See above.
2. **The in-process concurrency test is not a true simultaneous write.**
   JavaScript is single-threaded; the two connections interleave at the host call
   and then run their transactions one after the other. It genuinely tests the
   compare-and-set predicate (the loser must observe a moved row) but not
   SQLite-level locking. The separate-process test does test a genuine
   simultaneous write. Both are labelled as such in the test file.
3. **`E_BUSY` is mapped but never provoked.** Asserting it means holding a write
   lock past the 5 s busy timeout, which would make the suite slow and flaky.
4. **No real host integration.** The adapters in the tests are synthetic
   fixtures. They do not prove that the receiving application's own
   authorization, project store, mission engine or storage really behave this way.
   That is the technical lead's integration work in their own workspace.
5. **No web server or download route.** `getDownloadDescriptor` returns an opaque
   reference; serving bytes from an authenticated route is deliberately the host's
   job and is not implemented or tested here.
6. **Single-node only.** No distributed locking is attempted and none claimed.

## What the receiving lead still has to do

Host-side authentication and actor authorization, wiring the adapters to the real
project store, mission engine, artifact store and resource catalog, the release
renderer, download serving, and the UI. This module is the extension, not the
application. Nothing here should be read as production-ready authorization.
