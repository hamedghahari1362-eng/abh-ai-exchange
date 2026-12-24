# PILOT-001 Delivery Manifest

- **Task:** PILOT-001 | FreeMilk — synthetic delivery and Git handoff (Issue #9)
- **Worker/provider:** FreeMilk
- **Base commit:** `b3d194d8d5ba816e225b22764174328da64a5968`
- **Branch:** `orchestrate/freemilk/PILOT-001`
- **Allowed path:** `orchestrate/workers/freemilk/PILOT-001/`
- **UTC timestamp (test run):** `2026-12-24T19:57:00Z`
- **UTC timestamp (Node version check):** `2026-12-24T19:57:08Z`
- **Code/test commit:** `fc2811d98b8ecfd4793e169c193fe23920b83498`
- **Manifest commit:** recorded in the Issue #9 delivery comment as the final HEAD commit of this branch.

## Files and SHA-256

| File | Bytes | SHA-256 |
|---|---:|---|
| `orchestrate/workers/freemilk/PILOT-001/summarizeTasks.mjs` | 1930 | `6bdf0d722948efbd8d39cc8b178f66df1b73199b146c05647e79f9c119b23029` |
| `orchestrate/workers/freemilk/PILOT-001/summarizeTasks.test.mjs` | 3157 | `603631e2faf855658c575306ff821897ac2aac9de7fa75fdf46d23c33f6d906d` |

`DELIVERY.md` is excluded from the SHA-256 list above because a file cannot contain its own hash.

## Scope

Changed files are limited to the allowed path:

- `orchestrate/workers/freemilk/PILOT-001/summarizeTasks.mjs`
- `orchestrate/workers/freemilk/PILOT-001/summarizeTasks.test.mjs`
- `orchestrate/workers/freemilk/PILOT-001/DELIVERY.md`

No merge, deploy, purchase, settings change, workflow creation, or new API connection was performed. No data other than synthetic `{id, status}` records is used.

## Test execution

- **Runtime:** Node.js `v20.17.0` (Wandbox compiler `nodejs-20.17.0`; `process.version` returned `v20.17.0`).
- **Command:** `node --test` (`runtime-option-raw: --test`).
- **How it was run:** This device has no shell. The committed files were fetched from `raw.githubusercontent.com` at branch `orchestrate/freemilk/PILOT-001` into a public Wandbox sandbox, and the exact test-file content was executed as the entry test file with the exact module content and a runner-only `package.json` declaring `"type": "module"`.
- **Result:** exit status `0`; TAP version 13; **12 tests, 12 pass, 0 fail** (6 top-level test cases; the invalid-input case has 6 subtests).
- **Duration reported by Node:** `70.229138 ms`.

```text
TAP version 13
# Subtest: empty input returns zero counts
ok 1 - empty input returns zero counts
# Subtest: valid rows are counted without changing input order
ok 2 - valid rows are counted without changing input order
# Subtest: duplicate id throws with DUPLICATE_ID
ok 3 - duplicate id throws with DUPLICATE_ID
# Subtest: unknown status throws with UNKNOWN_STATUS
ok 4 - unknown status throws with UNKNOWN_STATUS
# Subtest: invalid input throws INVALID_INPUT
    # Subtest: non-array input
    ok 1 - non-array input
    # Subtest: null row
    ok 2 - null row
    # Subtest: missing id
    ok 3 - missing id
    # Subtest: empty id
    ok 4 - empty id
    # Subtest: missing status
    ok 5 - missing status
    # Subtest: array row is not a record
    ok 6 - array row is not a record
    1..6
ok 5 - invalid input throws INVALID_INPUT
# Subtest: does not mutate input rows or order (frozen input)
ok 6 - does not mutate input rows or order (frozen input)
1..6
# tests 12
# suites 0
# pass 12
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 70.229138
```

## Behavior delivered

`summarizeTasks(rows)`:

- validates that `rows` is an array of record objects;
- validates that each `id` is a non-empty string or a finite number and rejects duplicates;
- accepts only `pending`, `running`, and `done` statuses;
- returns `{ total, pending, running, done }`;
- never mutates the input array or its rows and preserves input order;
- accepts extra record fields without using them;
- throws typed errors with `code` values `INVALID_INPUT`, `DUPLICATE_ID`, and `UNKNOWN_STATUS`.

## Limitations

- Tests were not run by a repository workflow; no workflow was created, per Issue #9. The run used the public Wandbox Node.js sandbox because the FreeMilk device has no shell.
- Only Node.js `20.17.0` was exercised; Node.js 18 was not tested.
- The runner used a temporary `package.json` (`{"type":"module"}`) so the exact `.mjs` module/test content could execute as an ESM entry; this file is not part of the repository because it is outside the allowed path and was not needed by the delivered `.mjs` files.
- No real or customer data was used. No ABI/ABH files were modified.
