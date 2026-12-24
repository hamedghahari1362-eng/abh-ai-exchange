// PILOT-002: dependency-free synthetic dispatch record validation.

const VALID_WORKERS = new Set(["freemilk", "freebuff", "codex"]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireNonBlankString(record, field) {
  if (!Object.prototype.hasOwnProperty.call(record, field)) {
    throw new TypeError(`Missing required field: ${field}`);
  }
  const value = record[field];
  if (typeof value !== "string") {
    throw new TypeError(`Field ${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`Field ${field} must not be blank`);
  }
  return trimmed;
}

export function validateDispatch(record) {
  if (!isPlainObject(record)) {
    throw new TypeError("record must be a non-null plain object");
  }

  const taskId = requireNonBlankString(record, "taskId");
  const worker = requireNonBlankString(record, "worker");
  const branch = requireNonBlankString(record, "branch");

  if (!VALID_WORKERS.has(worker)) {
    throw new TypeError(
      `Unsupported worker: ${worker}. Valid workers: ${[...VALID_WORKERS].join(", ")}`,
    );
  }

  if (!Object.prototype.hasOwnProperty.call(record, "attempt")) {
    throw new TypeError("Missing required field: attempt");
  }
  const { attempt } = record;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) {
    throw new TypeError("Field attempt must be an integer >= 1");
  }

  return { taskId, worker, branch, attempt };
}
