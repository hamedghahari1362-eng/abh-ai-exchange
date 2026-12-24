import { test } from "node:test";
import assert from "node:assert/strict";
import { validateDispatch } from "./validateDispatch.mjs";

const VALID = {
  taskId: "PILOT-002",
  worker: "freebuff",
  branch: "orchestrate/freebuff/PILOT-002",
  attempt: 1,
};

test("accepts valid synthetic data for each allowed worker", () => {
  for (const worker of ["freemilk", "freebuff", "codex"]) {
    const result = validateDispatch({ ...VALID, worker });
    assert.deepEqual(result, { ...VALID, worker });
  }
});

test("returns a new object with precisely the four normalized fields", () => {
  const record = { ...VALID, extra: "ignored" };
  const result = validateDispatch(record);
  assert.notEqual(result, record);
  assert.deepEqual(Object.keys(result).sort(), ["attempt", "branch", "taskId", "worker"]);
  assert.equal("extra" in result, false);
});

test("trims whitespace from string fields", () => {
  const result = validateDispatch({
    taskId: "  PLOT-9  ",
    worker: " codex ",
    branch: "\t orchestrate/codex/T-1 \n",
    attempt: 3,
  });
  assert.deepEqual(result, {
    taskId: "PLOT-9",
    worker: "codex",
    branch: "orchestrate/codex/T-1",
    attempt: 3,
  });
});

test("rejects empty and whitespace-only fields with TypeError", () => {
  assert.throws(() => validateDispatch({ ...VALID, taskId: "" }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, worker: "   " }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, branch: "" }), TypeError);
});

test("rejects missing fields with TypeError", () => {
  for (const field of ["taskId", "worker", "branch", "attempt"]) {
    const record = { ...VALID };
    delete record[field];
    assert.throws(() => validateDispatch(record), TypeError);
  }
});

test("rejects non-string fields with TypeError", () => {
  assert.throws(() => validateDispatch({ ...VALID, taskId: 123 }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, branch: null }), TypeError);
});

test("rejects unsupported worker with TypeError", () => {
  assert.throws(() => validateDispatch({ ...VALID, worker: "gemini" }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, worker: "FREEBUFF" }), TypeError);
});

test("rejects zero, negative, fractional, and non-number attempt with TypeError", () => {
  assert.throws(() => validateDispatch({ ...VALID, attempt: 0 }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, attempt: -1 }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, attempt: 1.5 }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, attempt: "1" }), TypeError);
  assert.throws(() => validateDispatch({ ...VALID, attempt: NaN }), TypeError);
});

test("rejects nonobject, null, and array input with TypeError", () => {
  assert.throws(() => validateDispatch(null), TypeError);
  assert.throws(() => validateDispatch(undefined), TypeError);
  assert.throws(() => validateDispatch("record"), TypeError);
  assert.throws(() => validateDispatch(42), TypeError);
  assert.throws(() => validateDispatch(["taskId", "worker", "branch", "attempt"]), TypeError);
  assert.throws(() => validateDispatch(new Date()), TypeError);
});

test("does not mutate the input record", () => {
  const record = {
    taskId: "  PILOT-002  ",
    worker: " freebuff ",
    branch: " orchestrate/freebuff/PILOT-002 ",
    attempt: 2,
  };
  const before = structuredClone(record);
  const result = validateDispatch(record);
  assert.deepEqual(record, before);
  assert.equal(record.taskId, "  PILOT-002  ");
  assert.equal(record.worker, " freebuff ");
  assert.equal(record.branch, " orchestrate/freebuff/PILOT-002 ");
  assert.notEqual(result, record);
});
