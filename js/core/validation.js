/**
 * Pure Validation Core for the six approved collections.
 * This module has zero dependencies on DOM, LocalStorage, or Repository.
 */

export const VALID_COLLECTIONS = Object.freeze([
  "tasks",
  "habits",
  "goals",
  "notes",
  "finance",
  "projects",
]);

export const VALIDATION_MODES = Object.freeze([
  "create",
  "update",
  "stored",
  "import",
]);

export const TASK_STATUSES = Object.freeze([
  "todo",
  "in_progress",
  "done",
  "cancelled",
]);

export const TASK_PRIORITIES = Object.freeze(["low", "medium", "high"]);

export const GOAL_PROJECT_STATUSES = Object.freeze([
  "active",
  "completed",
  "paused",
  "archived",
]);

export const FINANCE_TYPES = Object.freeze(["income", "expense"]);

export const VALIDATION_ERROR_CODES = Object.freeze({
  INVALID_COLLECTION: "INVALID_COLLECTION",
  INVALID_RECORD: "INVALID_RECORD",
  REQUIRED: "REQUIRED",
  INVALID_TYPE: "INVALID_TYPE",
  INVALID_FORMAT: "INVALID_FORMAT",
  INVALID_ENUM: "INVALID_ENUM",
  OUT_OF_RANGE: "OUT_OF_RANGE",
  UNKNOWN_FIELD: "UNKNOWN_FIELD",
  DUPLICATE_ID: "DUPLICATE_ID",
  IMMUTABLE_FIELD: "IMMUTABLE_FIELD",
  INVALID_REFERENCE: "INVALID_REFERENCE",
  REFERENCE_NOT_FOUND: "REFERENCE_NOT_FOUND",
  SCHEMA_UNSPECIFIED: "SCHEMA_UNSPECIFIED",
});

/**
 * Schema parts intentionally left open until detailed specs are approved.
 * Validation enforces top-level type constraints without guessing domain rules.
 */
export const UNSPECIFIED_SUBSCHEMAS = Object.freeze({
  "habits.schedule":
    "Phải là object thường hợp lệ JSON; cấu trúc chi tiết bên trong chưa được đặc tả.",
  "habits.target":
    "Phải là object thường hợp lệ JSON; cấu trúc chi tiết bên trong chưa được đặc tả.",
  "notes.linkedEntityType":
    "Chuỗi không rỗng khi liên kết; danh sách enum chính thức chưa được đặc tả.",
  "finance.currency":
    "Chuỗi không rỗng; chuẩn độ dài/mã tiền tệ chi tiết chưa được đặc tả.",
});

const COLLECTION_SET = new Set(VALID_COLLECTIONS);
const MODE_SET = new Set(VALIDATION_MODES);
const SYSTEM_FIELDS = Object.freeze(["id", "createdAt", "updatedAt"]);

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function describeActual(value) {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (!Number.isFinite(value)) return String(value);
    return "number";
  }
  if (typeof value === "string") {
    if (value.length === 0) return "empty string";
    if (value.trim().length === 0) return "whitespace string";
    return "string";
  }
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "bigint") return "bigint";
  if (typeof value === "function") return "function";
  if (typeof value === "symbol") return "symbol";
  if (value instanceof Date) return "Date";
  if (value instanceof RegExp) return "RegExp";
  if (value instanceof Map) return "Map";
  if (value instanceof Set) return "Set";
  return "object";
}

function createError({ code, path = "", message, expected, actual, meta }) {
  const error = { code, path, message };
  if (expected !== undefined) error.expected = expected;
  if (actual !== undefined) error.actual = actual;
  if (meta !== undefined) error.meta = meta;
  return error;
}

function isValidCalendarDateParts(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isValidCalendarDate(value) {
  if (typeof value !== "string") return false;
  const match = CALENDAR_DATE_PATTERN.exec(value);
  if (!match) return false;
  return isValidCalendarDateParts(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  );
}

function isValidIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidCalendarDateParts(year, month, day)) {
    return false;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return false;
  }

  if (match[8] !== "Z") {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }

  return Number.isFinite(Date.parse(value));
}

function isValidId(value) {
  return (
    (typeof value === "string" && value.trim().length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Recursively verify a nested value (e.g. habits.schedule/target) is JSON-safe
 * and clone plain objects/arrays without mutating caller input.
 */
function inspectJsonValue(value, path, errors, seen = new WeakSet()) {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.OUT_OF_RANGE,
          path,
          message: `Trường ${path} chứa số không biểu diễn được bằng JSON.`,
          expected: "finite number",
          actual: describeActual(value),
        }),
      );
      return value;
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Giá trị tại ${path} không được là undefined trong cấu trúc JSON.`,
        expected: "JSON-safe value",
        actual: "undefined",
      }),
    );
    return value;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.INVALID_FORMAT,
          path,
          message: `Trường ${path} chứa tham chiếu vòng.`,
          expected: "acyclic JSON array",
          actual: "circular reference",
        }),
      );
      return value;
    }
    seen.add(value);
    const cloned = value.map((item, idx) =>
      inspectJsonValue(item, `${path}[${idx}]`, errors, seen),
    );
    seen.delete(value);
    return cloned;
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.INVALID_FORMAT,
          path,
          message: `Trường ${path} chứa tham chiếu vòng.`,
          expected: "acyclic JSON object",
          actual: "circular reference",
        }),
      );
      return value;
    }
    seen.add(value);
    const cloned = {};
    for (const key of Object.keys(value).sort()) {
      const childPath = path ? `${path}.${key}` : key;
      try {
        cloned[key] = inspectJsonValue(value[key], childPath, errors, seen);
      } catch {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: childPath,
            message: `Không thể đọc thuộc tính ${childPath}.`,
            expected: "readable JSON property",
            actual: "unreadable",
          }),
        );
      }
    }
    seen.delete(value);
    return cloned;
  }

  errors.push(
    createError({
      code: VALIDATION_ERROR_CODES.INVALID_TYPE,
      path,
      message: `Trường ${path} chứa giá trị không biểu diễn được bằng JSON.`,
      expected: "JSON-safe value",
      actual: describeActual(value),
    }),
  );
  return value;
}

function validateIdValue(value, path, { nullable = false } = {}, errors) {
  if (nullable && value === null) {
    return null;
  }
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: nullable ? "string non-empty after trim | finite number | null" : "string non-empty after trim | finite number",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.OUT_OF_RANGE,
          path,
          message: `Trường ${path} phải là ID số hữu hạn.`,
          expected: "finite number",
          actual: describeActual(value),
        }),
      );
    }
    return value;
  }
  if (typeof value !== "string") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là chuỗi ID không rỗng sau khi trim hoặc số hữu hạn${nullable ? " hoặc null" : ""}.`,
        expected: nullable ? "string non-empty after trim | finite number | null" : "string non-empty after trim | finite number",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (value.trim().length === 0) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} không được để trống.`,
        expected: "non-empty string after trim",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return value;
}

function validateTimestampValue(value, path, { nullable = false } = {}, errors) {
  if (nullable && value === null) {
    return null;
  }
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: nullable ? "ISO 8601 timestamp | null" : "ISO 8601 timestamp",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "string") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là chuỗi timestamp ISO 8601${nullable ? " hoặc null" : ""}.`,
        expected: nullable ? "ISO 8601 timestamp | null" : "ISO 8601 timestamp",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (!isValidIsoTimestamp(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_FORMAT,
        path,
        message: `Trường ${path} phải là timestamp ISO 8601 hợp lệ có múi giờ.`,
        expected: "YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM)",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return value;
}

function validateCalendarDateValue(value, path, { nullable = false } = {}, errors) {
  if (nullable && value === null) {
    return null;
  }
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: nullable ? "YYYY-MM-DD | null" : "YYYY-MM-DD",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "string") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là chuỗi ngày YYYY-MM-DD${nullable ? " hoặc null" : ""}.`,
        expected: nullable ? "YYYY-MM-DD | null" : "YYYY-MM-DD",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (!isValidCalendarDate(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_FORMAT,
        path,
        message: `Trường ${path} phải là ngày lịch tồn tại thực tế theo định dạng YYYY-MM-DD.`,
        expected: "YYYY-MM-DD",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return value;
}

function validateStringValue(
  value,
  path,
  { nonEmpty = false, nullable = false, trimmed = false } = {},
  errors,
) {
  if (nullable && value === null) {
    return null;
  }
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: nullable ? "string | null" : "string",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "string") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là chuỗi${nullable ? " hoặc null" : ""}.`,
        expected: nullable ? "string | null" : "string",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (nonEmpty && value.trim().length === 0) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} không được để trống hoặc chỉ chứa khoảng trắng.`,
        expected: "non-empty string",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (trimmed && value !== value.trim()) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_FORMAT,
        path,
        message: `Trường ${path} không được có khoảng trắng ở đầu hoặc cuối.`,
        expected: "trimmed non-empty string",
        actual: "untrimmed string",
      }),
    );
    return value;
  }
  return value;
}

function validateEnumValue(value, path, allowedValues, errors) {
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: allowedValues.join(" | "),
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "string") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là chuỗi thuộc tập giá trị cho phép.`,
        expected: allowedValues.join(" | "),
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (!allowedValues.includes(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_ENUM,
        path,
        message: `Giá trị của ${path} không nằm trong danh sách cho phép.`,
        expected: allowedValues.join(" | "),
        actual: value,
      }),
    );
    return value;
  }
  return value;
}

function validateBooleanValue(value, path, errors) {
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: "boolean",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "boolean") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là boolean.`,
        expected: "boolean",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return value;
}

function validateNullableFiniteNumber(value, path, errors) {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: "finite number | null",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "number") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là số hữu hạn hoặc null.`,
        expected: "finite number | null",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (!Number.isFinite(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.OUT_OF_RANGE,
        path,
        message: `Trường ${path} phải là số hữu hạn.`,
        expected: "finite number | null",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return Object.is(value, -0) ? 0 : value;
}

function validatePositiveSafeInteger(value, path, errors) {
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: "positive safe integer",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (typeof value !== "number") {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là số nguyên dương an toàn.`,
        expected: "positive safe integer",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là số nguyên dương an toàn.`,
        expected: "positive safe integer",
        actual: Number.isFinite(value) ? "non-integer number" : describeActual(value),
      }),
    );
    return value;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.OUT_OF_RANGE,
        path,
        message: `Trường ${path} phải là số nguyên dương nằm trong phạm vi safe integer.`,
        expected: `integer in [1, ${Number.MAX_SAFE_INTEGER}]`,
        actual: value <= 0 ? "non-positive integer" : "unsafe integer",
      }),
    );
    return value;
  }
  return value;
}

function validateStringArray(value, path, errors) {
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: "string[]",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (!Array.isArray(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là một mảng chuỗi.`,
        expected: "string[]",
        actual: describeActual(value),
      }),
    );
    return value;
  }

  const normalized = [];
  for (let i = 0; i < value.length; i += 1) {
    const itemPath = `${path}[${i}]`;
    const item = value[i];
    if (typeof item !== "string") {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.INVALID_TYPE,
          path: itemPath,
          message: `Phần tử ${itemPath} phải là chuỗi.`,
          expected: "non-empty string",
          actual: describeActual(item),
        }),
      );
    } else if (item.trim().length === 0) {
      errors.push(
        createError({
          code: VALIDATION_ERROR_CODES.REQUIRED,
          path: itemPath,
          message: `Phần tử ${itemPath} không được để trống.`,
          expected: "non-empty string",
          actual: describeActual(item),
        }),
      );
    }
    normalized.push(item);
  }
  return normalized;
}

function validateUnspecifiedPlainObject(value, path, errors) {
  if (value === undefined) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.REQUIRED,
        path,
        message: `Trường ${path} là bắt buộc.`,
        expected: "object",
        actual: "undefined",
      }),
    );
    return value;
  }
  if (!isPlainObject(value)) {
    errors.push(
      createError({
        code: VALIDATION_ERROR_CODES.INVALID_TYPE,
        path,
        message: `Trường ${path} phải là một object hợp lệ.`,
        expected: "object",
        actual: describeActual(value),
      }),
    );
    return value;
  }
  return inspectJsonValue(value, path, errors);
}

const COLLECTION_SCHEMAS = Object.freeze({
  tasks: Object.freeze([
    { name: "title", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true }, e) },
    { name: "description", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "status", validate: (v, p, e) => validateEnumValue(v, p, TASK_STATUSES, e) },
    { name: "priority", validate: (v, p, e) => validateEnumValue(v, p, TASK_PRIORITIES, e) },
    { name: "dueAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: true }, e) },
    { name: "startAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: true }, e) },
    { name: "completedAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: true }, e) },
    { name: "projectId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
    { name: "goalId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
    { name: "parentTaskId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
  ]),
  habits: Object.freeze([
    { name: "name", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true }, e) },
    { name: "description", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "unit", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "isArchived", validate: (v, p, e) => validateBooleanValue(v, p, e) },
    { name: "startDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: false }, e) },
    { name: "endDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: true }, e) },
    { name: "schedule", validate: (v, p, e) => validateUnspecifiedPlainObject(v, p, e) },
    { name: "target", validate: (v, p, e) => validateUnspecifiedPlainObject(v, p, e) },
  ]),
  goals: Object.freeze([
    { name: "title", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true }, e) },
    { name: "description", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "status", validate: (v, p, e) => validateEnumValue(v, p, GOAL_PROJECT_STATUSES, e) },
    { name: "targetValue", validate: (v, p, e) => validateNullableFiniteNumber(v, p, e) },
    { name: "currentValue", validate: (v, p, e) => validateNullableFiniteNumber(v, p, e) },
    { name: "unit", validate: (v, p, e) => validateStringValue(v, p, { nullable: true }, e) },
    { name: "startDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: true }, e) },
    { name: "targetDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: true }, e) },
    { name: "completedAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: true }, e) },
  ]),
  notes: Object.freeze([
    { name: "title", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "content", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "tags", validate: (v, p, e) => validateStringArray(v, p, e) },
    { name: "isPinned", validate: (v, p, e) => validateBooleanValue(v, p, e) },
    { name: "linkedEntityType", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true, nullable: true, trimmed: true }, e) },
    { name: "linkedEntityId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
  ]),
  finance: Object.freeze([
    { name: "type", validate: (v, p, e) => validateEnumValue(v, p, FINANCE_TYPES, e) },
    { name: "amountMinor", validate: (v, p, e) => validatePositiveSafeInteger(v, p, e) },
    { name: "currency", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true, trimmed: true }, e) },
    { name: "categoryId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
    { name: "description", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "occurredAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: false }, e) },
    { name: "projectId", validate: (v, p, e) => validateIdValue(v, p, { nullable: true }, e) },
  ]),
  projects: Object.freeze([
    { name: "name", validate: (v, p, e) => validateStringValue(v, p, { nonEmpty: true }, e) },
    { name: "description", validate: (v, p, e) => validateStringValue(v, p, {}, e) },
    { name: "status", validate: (v, p, e) => validateEnumValue(v, p, GOAL_PROJECT_STATUSES, e) },
    { name: "startDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: true }, e) },
    { name: "targetDate", validate: (v, p, e) => validateCalendarDateValue(v, p, { nullable: true }, e) },
    { name: "completedAt", validate: (v, p, e) => validateTimestampValue(v, p, { nullable: true }, e) },
    { name: "color", validate: (v, p, e) => validateStringValue(v, p, { nullable: true }, e) },
  ]),
});

const FIELD_ORDER_BY_COLLECTION = Object.freeze(
  Object.fromEntries(
    VALID_COLLECTIONS.map((collection) => {
      const orderMap = new Map();
      SYSTEM_FIELDS.forEach((field, idx) => orderMap.set(field, idx));
      COLLECTION_SCHEMAS[collection].forEach((field, idx) =>
        orderMap.set(field.name, SYSTEM_FIELDS.length + idx),
      );
      return [collection, orderMap];
    }),
  ),
);

function getPathRank(collection, path) {
  const orderMap = FIELD_ORDER_BY_COLLECTION[collection];
  if (!orderMap || !path) return [-1, path];

  const arrayPrefixMatch = /^\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (arrayPrefixMatch) {
    const index = Number(arrayPrefixMatch[1]);
    const innerPath = arrayPrefixMatch[2] ?? "";
    const rootField = innerPath.split(/[.\[]/)[0];
    const fieldRank = orderMap.has(rootField)
      ? orderMap.get(rootField)
      : Number.MAX_SAFE_INTEGER;
    return [index, fieldRank, path];
  }

  const rootField = path.split(/[.\[]/)[0];
  const fieldRank = orderMap.has(rootField)
    ? orderMap.get(rootField)
    : Number.MAX_SAFE_INTEGER;
  return [0, fieldRank, path];
}

function compareErrors(collection, a, b) {
  const rankA = getPathRank(collection, a.path);
  const rankB = getPathRank(collection, b.path);

  for (let i = 0; i < Math.min(rankA.length, rankB.length); i += 1) {
    if (rankA[i] < rankB[i]) return -1;
    if (rankA[i] > rankB[i]) return 1;
  }
  if (a.code < b.code) return -1;
  if (a.code > b.code) return 1;
  if (a.message < b.message) return -1;
  if (a.message > b.message) return 1;
  return 0;
}

function sortErrors(collection, errors) {
  return [...errors].sort((a, b) => compareErrors(collection, a, b));
}

function resolveSnapshotRecords(referenceSource, targetCollection) {
  if (!referenceSource || typeof referenceSource !== "object") {
    return { available: false };
  }

  if (Array.isArray(referenceSource[targetCollection])) {
    return { available: true, records: referenceSource[targetCollection] };
  }

  if (
    isPlainObject(referenceSource.snapshots) &&
    Array.isArray(referenceSource.snapshots[targetCollection])
  ) {
    return {
      available: true,
      records: referenceSource.snapshots[targetCollection],
    };
  }

  if (typeof referenceSource.getAll === "function") {
    try {
      const result = referenceSource.getAll(targetCollection);
      if (result?.ok === true && Array.isArray(result.records)) {
        return { available: true, records: result.records };
      }
      return { available: false, error: result?.error ?? null };
    } catch {
      return { available: false };
    }
  }

  return { available: false };
}

/**
 * Create a pure validator configured for the application schema.
 * Accepts optional idFactory/clock dependencies for configuration parity
 * without auto-generating IDs or mutating caller timestamps.
 */
export function createValidator({ idFactory, clock } = {}) {
  const config = { idFactory, clock };

  function validateReferences(collection, record, referenceSource) {
    if (typeof collection !== "string" || !COLLECTION_SET.has(collection)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_COLLECTION,
            path: "",
            message: `Collection không hợp lệ. Cho phép: ${VALID_COLLECTIONS.join(", ")}.`,
            expected: VALID_COLLECTIONS.join(" | "),
            actual: describeActual(collection),
          }),
        ],
      };
    }

    if (!isPlainObject(record)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: "",
            message: "Bản ghi kiểm tra tham chiếu phải là một object thường.",
            expected: "object",
            actual: describeActual(record),
          }),
        ],
      };
    }

    const errors = [];

    function checkForeignKey(field, targetCollection, value) {
      if (value === null || value === undefined) {
        return;
      }
      if (!isValidId(value)) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
            path: field,
            message: `ID tham chiếu ${field} phải là chuỗi không rỗng sau khi trim hoặc số hữu hạn.`,
            expected: "non-empty string after trim | finite number",
            actual: describeActual(value),
          }),
        );
        return;
      }

      if (
        collection === "tasks" &&
        field === "parentTaskId" &&
        isValidId(record.id) &&
        value === record.id
      ) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
            path: field,
            message: "Task không thể tham chiếu chính nó làm parentTaskId.",
            expected: "different existing task id",
            actual: "self-reference",
          }),
        );
        return;
      }

      const snapshot = resolveSnapshotRecords(referenceSource, targetCollection);
      if (!snapshot.available) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
            path: field,
            message: `Không thể xác minh tham chiếu ${field} vì thiếu snapshot của collection "${targetCollection}".`,
            expected: `snapshot for ${targetCollection}`,
            actual: "missing snapshot",
            meta: { reason: "SNAPSHOT_UNAVAILABLE", targetCollection },
          }),
        );
        return;
      }

      const found = snapshot.records.some(
        (item) => isPlainObject(item) && item.id === value,
      );
      if (!found) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND,
            path: field,
            message: `Không tìm thấy bản ghi đích trong "${targetCollection}" cho ${field}.`,
            expected: `existing ${targetCollection} id`,
            actual: "missing reference",
            meta: { targetCollection },
          }),
        );
      }
    }

    if (collection === "tasks") {
      checkForeignKey("projectId", "projects", record.projectId);
      checkForeignKey("goalId", "goals", record.goalId);
      checkForeignKey("parentTaskId", "tasks", record.parentTaskId);
    } else if (collection === "finance") {
      checkForeignKey("projectId", "projects", record.projectId);
    } else if (collection === "notes") {
      const entityType = record.linkedEntityType;
      const entityId = record.linkedEntityId;
      if (
        typeof entityType === "string" &&
        entityType.trim().length > 0 &&
        entityId !== null &&
        entityId !== undefined
      ) {
        if (!["tasks", "goals", "projects"].includes(entityType)) {
          errors.push(
            createError({
              code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
              path: "linkedEntityType",
              message: "linkedEntityType phải là tasks, goals hoặc projects.",
              expected: "tasks | goals | projects",
              actual: "unspecified entity type",
            }),
          );
        } else {
          checkForeignKey("linkedEntityId", entityType, entityId);
        }
      }
    }

    if (errors.length > 0) {
      return {
        ok: false,
        value: null,
        errors: sortErrors(collection, errors),
      };
    }

    return { ok: true, value: record, errors: [] };
  }

  function validateRecord(collection, input, options = {}) {
    void config;

    if (typeof collection !== "string" || !COLLECTION_SET.has(collection)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_COLLECTION,
            path: "",
            message: `Collection không hợp lệ. Cho phép: ${VALID_COLLECTIONS.join(", ")}.`,
            expected: VALID_COLLECTIONS.join(" | "),
            actual: describeActual(collection),
          }),
        ],
      };
    }

    if (!isPlainObject(options)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: "options",
            message: "Tùy chọn validation phải là một object.",
            expected: "object",
            actual: describeActual(options),
          }),
        ],
      };
    }

    const mode = options.mode ?? "create";
    if (typeof mode !== "string" || !MODE_SET.has(mode)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_ENUM,
            path: "options.mode",
            message: "Chế độ validation không hợp lệ.",
            expected: VALIDATION_MODES.join(" | "),
            actual: describeActual(mode),
          }),
        ],
      };
    }

    if (!isPlainObject(input)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: "",
            message: "Bản ghi đầu vào phải là một object thường.",
            expected: "object",
            actual: describeActual(input),
          }),
        ],
      };
    }

    const errors = [];
    const existingRecord = options.existingRecord ?? null;
    let candidate = input;
    let idImmutableFailed = false;
    let createdAtImmutableFailed = false;

    if (mode === "update" && existingRecord !== null) {
      if (!isPlainObject(existingRecord)) {
        return {
          ok: false,
          value: null,
          errors: [
            createError({
              code: VALIDATION_ERROR_CODES.INVALID_RECORD,
              path: "existingRecord",
              message: "Bản ghi hiện có (existingRecord) phải là một object thường.",
              expected: "object",
              actual: describeActual(existingRecord),
            }),
          ],
        };
      }

      if (hasOwn.call(input, "id") && input.id !== existingRecord.id) {
        idImmutableFailed = true;
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.IMMUTABLE_FIELD,
            path: "id",
            message: "Trường id không được phép thay đổi khi cập nhật.",
            expected: "unchanged id",
            actual: "modified",
          }),
        );
      }

      if (
        hasOwn.call(input, "createdAt") &&
        input.createdAt !== existingRecord.createdAt
      ) {
        createdAtImmutableFailed = true;
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.IMMUTABLE_FIELD,
            path: "createdAt",
            message: "Trường createdAt không được phép thay đổi khi cập nhật.",
            expected: "unchanged createdAt",
            actual: "modified",
          }),
        );
      }

      try {
        candidate = { ...existingRecord, ...input };
      } catch {
        return {
          ok: false,
          value: null,
          errors: [
            createError({
              code: VALIDATION_ERROR_CODES.INVALID_RECORD,
              path: "",
              message: "Không thể ghép bản ghi hiện có với dữ liệu cập nhật.",
              expected: "readable object",
              actual: "unreadable",
            }),
          ],
        };
      }
    }

    const schemaFields = COLLECTION_SCHEMAS[collection];
    const allowedFieldSet = new Set([
      ...SYSTEM_FIELDS,
      ...schemaFields.map((field) => field.name),
    ]);

    let candidateKeys;
    try {
      candidateKeys = Object.keys(candidate);
    } catch {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: "",
            message: "Không thể đọc danh sách thuộc tính của bản ghi.",
            expected: "readable object",
            actual: "unreadable",
          }),
        ],
      };
    }

    for (const key of candidateKeys.sort()) {
      if (!allowedFieldSet.has(key)) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.UNKNOWN_FIELD,
            path: key,
            message: `Trường "${key}" không thuộc schema của collection "${collection}".`,
            expected: "known schema field",
            actual: "unknown field",
          }),
        );
      }
    }

    const normalized = {};

    function readProp(fieldName) {
      if (!hasOwn.call(candidate, fieldName)) {
        return { present: false, value: undefined };
      }
      try {
        return { present: true, value: candidate[fieldName] };
      } catch {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_RECORD,
            path: fieldName,
            message: `Không thể đọc giá trị trường ${fieldName}.`,
            expected: "readable property",
            actual: "unreadable",
          }),
        );
        return { present: true, readError: true, value: undefined };
      }
    }

    const requireSystemFields = mode !== "create";

    // System field: id
    const idProp = readProp("id");
    if (!idProp.readError && !idImmutableFailed) {
      if (requireSystemFields || idProp.present) {
        normalized.id = validateIdValue(idProp.value, "id", { nullable: false }, errors);
      }
    }

    // System field: createdAt
    const createdAtProp = readProp("createdAt");
    if (!createdAtProp.readError && !createdAtImmutableFailed) {
      if (requireSystemFields || createdAtProp.present) {
        normalized.createdAt = validateTimestampValue(
          createdAtProp.value,
          "createdAt",
          { nullable: false },
          errors,
        );
      }
    }

    // System field: updatedAt
    const updatedAtProp = readProp("updatedAt");
    if (!updatedAtProp.readError) {
      if (requireSystemFields || updatedAtProp.present) {
        normalized.updatedAt = validateTimestampValue(
          updatedAtProp.value,
          "updatedAt",
          { nullable: false },
          errors,
        );
      }
    }

    // Schema fields
    for (const field of schemaFields) {
      const prop = readProp(field.name);
      if (prop.readError) {
        continue;
      }
      normalized[field.name] = field.validate(prop.value, field.name, errors);
    }

    // Cross-field rule for notes
    if (collection === "notes") {
      const entityType = candidate.linkedEntityType;
      const entityId = candidate.linkedEntityId;
      const typeIsNull = entityType === null;
      const idIsNull = entityId === null;
      const typeIsValidString =
        typeof entityType === "string" &&
        entityType.trim().length > 0 &&
        entityType === entityType.trim();
      const idIsValid = isValidId(entityId);

      if (typeIsNull && idIsValid) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
            path: "linkedEntityType",
            message:
              "linkedEntityType phải có giá trị khi linkedEntityId không phải null.",
            expected: "non-empty string",
            actual: "null",
          }),
        );
      } else if (typeIsValidString && idIsNull) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_REFERENCE,
            path: "linkedEntityId",
            message:
              "linkedEntityId phải có giá trị khi linkedEntityType không phải null.",
            expected: "non-empty string",
            actual: "null",
          }),
        );
      }
    }

    // Duplicate ID check against collectionRecords snapshot when supplied
    const collectionRecords = options.collectionRecords;
    if (
      Array.isArray(collectionRecords) &&
      !idImmutableFailed &&
      isValidId(normalized.id)
    ) {
      const duplicateExists = collectionRecords.some((existing) => {
        if (!isPlainObject(existing)) return false;
        if (
          mode === "update" &&
          existingRecord &&
          existing === existingRecord
        ) {
          return false;
        }
        if (
          mode === "update" &&
          existingRecord &&
          existing.id === existingRecord.id
        ) {
          return false;
        }
        return existing.id === normalized.id;
      });

      if (duplicateExists) {
        errors.push(
          createError({
            code: VALIDATION_ERROR_CODES.DUPLICATE_ID,
            path: "id",
            message: `ID "${normalized.id}" đã tồn tại trong collection "${collection}".`,
            expected: "unique id",
            actual: "duplicate id",
          }),
        );
      }
    }

    // Optional reference validation
    if (options.checkReferences === true) {
      const refSource =
        options.snapshots ?? options.referenceData ?? options.repository ?? null;
      const refResult = validateReferences(collection, normalized, refSource);
      if (!refResult.ok) {
        errors.push(...refResult.errors);
      }
    }

    if (errors.length > 0) {
      return {
        ok: false,
        value: null,
        errors: sortErrors(collection, errors),
      };
    }

    return {
      ok: true,
      value: normalized,
      errors: [],
    };
  }

  function validateCollection(collection, input, options = {}) {
    if (typeof collection !== "string" || !COLLECTION_SET.has(collection)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_COLLECTION,
            path: "",
            message: `Collection không hợp lệ. Cho phép: ${VALID_COLLECTIONS.join(", ")}.`,
            expected: VALID_COLLECTIONS.join(" | "),
            actual: describeActual(collection),
          }),
        ],
        items: [],
      };
    }

    if (!Array.isArray(input)) {
      return {
        ok: false,
        value: null,
        errors: [
          createError({
            code: VALIDATION_ERROR_CODES.INVALID_TYPE,
            path: "",
            message: `Dữ liệu collection "${collection}" phải là một mảng.`,
            expected: "array",
            actual: describeActual(input),
          }),
        ],
        items: [],
      };
    }

    const mode = options?.mode ?? "import";
    const seenIds = new Map();
    const allErrors = [];
    const items = [];
    const normalizedRecords = [];

    for (let index = 0; index < input.length; index += 1) {
      const itemResult = validateRecord(collection, input[index], {
        ...options,
        mode,
        collectionRecords: undefined,
      });

      const itemErrors = [...itemResult.errors];
      const recordId = isPlainObject(input[index]) ? input[index].id : undefined;

      if (isValidId(recordId)) {
        if (seenIds.has(recordId)) {
          itemErrors.push(
            createError({
              code: VALIDATION_ERROR_CODES.DUPLICATE_ID,
              path: "id",
              message: `ID "${recordId}" bị trùng trong collection "${collection}".`,
              expected: "unique id",
              actual: "duplicate id",
              meta: { firstIndex: seenIds.get(recordId) },
            }),
          );
        } else {
          seenIds.set(recordId, index);
        }
      }

      const sortedItemErrors = sortErrors(collection, itemErrors);
      const itemOk = sortedItemErrors.length === 0;

      items.push({
        index,
        ok: itemOk,
        value: itemOk ? itemResult.value : null,
        errors: sortedItemErrors,
      });

      if (itemOk) {
        normalizedRecords.push(itemResult.value);
      } else {
        for (const err of sortedItemErrors) {
          const prefixedPath = err.path
            ? `[${index}].${err.path}`
            : `[${index}]`;
          allErrors.push({
            ...err,
            path: prefixedPath,
          });
        }
      }
    }

    if (allErrors.length > 0) {
      return {
        ok: false,
        value: null,
        errors: sortErrors(collection, allErrors),
        items,
      };
    }

    return {
      ok: true,
      value: normalizedRecords,
      errors: [],
      items,
    };
  }

  return {
    validateRecord,
    validateCollection,
    validateReferences,
  };
}

/** Default pure validator instance for application modules. */
export const validator = createValidator();
