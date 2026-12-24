const ALLOWED_STATUSES = new Set(['pending', 'running', 'done']);

function isValidId(value) {
  return (
    (typeof value === 'string' && value.trim().length > 0) ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function idKey(value) {
  return `${typeof value}:${String(value)}`;
}

/**
 * Validate synthetic task rows and return aggregate counts.
 * The input array and its rows are read-only and their order is preserved.
 *
 * @param {Array<{id: string | number, status: 'pending' | 'running' | 'done'}>} rows
 * @returns {{total: number, pending: number, running: number, done: number}}
 */
export function summarizeTasks(rows) {
  if (!Array.isArray(rows)) {
    const error = new TypeError('rows must be an array');
    error.code = 'INVALID_INPUT';
    throw error;
  }

  const counts = { total: rows.length, pending: 0, running: 0, done: 0 };
  const seenIds = new Set();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];

    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      const error = new TypeError(`row at index ${index} must be an object`);
      error.code = 'INVALID_INPUT';
      throw error;
    }

    if (!isValidId(row.id)) {
      const error = new TypeError(`row at index ${index} has an invalid id`);
      error.code = 'INVALID_INPUT';
      throw error;
    }

    const key = idKey(row.id);
    if (seenIds.has(key)) {
      const error = new Error(`duplicate id: ${String(row.id)}`);
      error.code = 'DUPLICATE_ID';
      throw error;
    }
    seenIds.add(key);

    if (typeof row.status !== 'string' || !ALLOWED_STATUSES.has(row.status)) {
      const error = new RangeError(
        `row at index ${index} has unknown status: ${String(row.status)}`,
      );
      error.code = 'UNKNOWN_STATUS';
      throw error;
    }

    counts[row.status] += 1;
  }

  return counts;
}

export default summarizeTasks;
