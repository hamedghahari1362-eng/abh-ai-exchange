import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTasks } from './summarizeTasks.mjs';

test('empty input returns zero counts', () => {
  assert.deepEqual(summarizeTasks([]), {
    total: 0,
    pending: 0,
    running: 0,
    done: 0,
  });
});

test('valid rows are counted without changing input order', () => {
  const rows = [
    { id: 'b', status: 'pending' },
    { id: 'a', status: 'done' },
    { id: 'c', status: 'running' },
    { id: 'd', status: 'pending' },
    { id: 'e', status: 'done' },
  ];

  assert.deepEqual(summarizeTasks(rows), {
    total: 5,
    pending: 2,
    running: 1,
    done: 2,
  });
  assert.deepEqual(rows.map((row) => row.id), ['b', 'a', 'c', 'd', 'e']);
});

test('duplicate id throws with DUPLICATE_ID', () => {
  assert.throws(
    () =>
      summarizeTasks([
        { id: 'task-1', status: 'pending' },
        { id: 'task-1', status: 'done' },
      ]),
    (error) => error instanceof Error && error.code === 'DUPLICATE_ID',
  );
});

test('unknown status throws with UNKNOWN_STATUS', () => {
  assert.throws(
    () => summarizeTasks([{ id: 'task-1', status: 'blocked' }]),
    (error) => error instanceof RangeError && error.code === 'UNKNOWN_STATUS',
  );
});

test('invalid input throws INVALID_INPUT', async (t) => {
  await t.test('non-array input', () => {
    assert.throws(
      () => summarizeTasks({ id: 'task-1', status: 'pending' }),
      (error) => error instanceof TypeError && error.code === 'INVALID_INPUT',
    );
  });

  await t.test('null row', () => {
    assert.throws(
      () => summarizeTasks([null]),
      (error) => error instanceof TypeError && error.code === 'INVALID_INPUT',
    );
  });

  await t.test('missing id', () => {
    assert.throws(
      () => summarizeTasks([{ status: 'pending' }]),
      (error) => error instanceof TypeError && error.code === 'INVALID_INPUT',
    );
  });

  await t.test('empty id', () => {
    assert.throws(
      () => summarizeTasks([{ id: '   ', status: 'pending' }]),
      (error) => error instanceof TypeError && error.code === 'INVALID_INPUT',
    );
  });

  await t.test('missing status', () => {
    assert.throws(
      () => summarizeTasks([{ id: 'task-1' }]),
      (error) => error instanceof RangeError && error.code === 'UNKNOWN_STATUS',
    );
  });

  await t.test('array row is not a record', () => {
    assert.throws(
      () => summarizeTasks([['task-1', 'pending']]),
      (error) => error instanceof TypeError && error.code === 'INVALID_INPUT',
    );
  });
});

test('does not mutate input rows or order (frozen input)', () => {
  const rows = Object.freeze([
    Object.freeze({ id: 'task-z', status: 'done' }),
    Object.freeze({ id: 'task-a', status: 'pending' }),
    Object.freeze({ id: 'task-m', status: 'running' }),
  ]);
  const beforeJson = JSON.stringify(rows);
  const beforeOrder = rows.map((row) => row.id);

  const result = summarizeTasks(rows);

  assert.equal(JSON.stringify(rows), beforeJson);
  assert.deepEqual(rows.map((row) => row.id), beforeOrder);
  assert.deepEqual(result, {
    total: 3,
    pending: 1,
    running: 1,
    done: 1,
  });
});
