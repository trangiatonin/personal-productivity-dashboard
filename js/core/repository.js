import { localProvider, createLocalProvider } from "./providers/local-provider.js";
import { validator as defaultValidator } from "./validation.js";

/** Business data collections managed by the repository. */
export const COLLECTIONS = Object.freeze([
  "tasks",
  "habits",
  "goals",
  "notes",
  "finance",
  "projects",
]);

const VALID_COLLECTIONS = new Set(COLLECTIONS);

function failure(code, message, details = {}) {
  return { ok: false, ...details, error: { code, message } };
}

function isValidId(id) {
  return (
    (typeof id === "string" && id.trim() !== "") ||
    (typeof id === "number" && Number.isFinite(id))
  );
}

function isRecordObject(value) {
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

function makeId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fall back to a local identifier if the runtime blocks crypto access.
  }

  return `ppd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function createRepositoryError(operation, storageResult, collection) {
  const storageError = storageResult?.error?.details ?? storageResult?.error;
  const cause = storageError
    ? { code: storageError.code ?? "UNKNOWN_STORAGE_ERROR", message: storageError.message }
    : null;
  const isInvalidJson = cause?.code === "INVALID_JSON";

  return failure(
    isInvalidJson ? "INVALID_COLLECTION_DATA" : "STORAGE_ERROR",
    isInvalidJson
      ? `Dữ liệu collection "${collection}" không phải JSON hợp lệ và được giữ nguyên.`
      : `Không thể ${operation} dữ liệu collection "${collection}".`,
    cause ? { cause } : {},
  );
}

function validationFailure(collection, errors) {
  return {
    ok: false,
    error: {
      code: "VALIDATION_FAILED",
      message: "Dữ liệu collection không hợp lệ.",
      details: {
        collection,
        errors,
      },
    },
  };
}

/**
 * Create a repository backed by an async provider. The optional validator
 * supports isolated tests without changing the application's default provider.
 */
export function createRepository(provider = localProvider, options = {}) {
  // Accept the legacy Storage Service injection as a migration convenience.
  const dataProvider = typeof provider?.getAll === "function"
    ? provider
    : createLocalProvider(provider);
  const recordValidator = options?.validator ?? defaultValidator;
  function validateCollection(collection) {
    if (typeof collection !== "string" || !VALID_COLLECTIONS.has(collection)) {
      return failure(
        "INVALID_COLLECTION",
        `Collection không hợp lệ. Cho phép: ${COLLECTIONS.join(", ")}.`,
      );
    }

    return { ok: true };
  }

  async function readCollection(collection) {
    const validation = validateCollection(collection);
    if (!validation.ok) {
      return validation;
    }

    let result;
    try {
      result = await dataProvider.getAll(collection);
    } catch (cause) {
      return createRepositoryError("đọc", { error: { code: "PROVIDER_ERROR", message: cause?.message } }, collection);
    }

    if (!result || result.ok !== true) {
      return createRepositoryError("đọc", { error: result?.error }, collection);
    }
    if (!Array.isArray(result.records)) {
      return failure(
        "INVALID_COLLECTION_DATA",
        `Dữ liệu collection "${collection}" phải là một array.`,
      );
    }

    const seenIds = new Set();
    for (const record of result.records) {
      if (!isRecordObject(record) || !isValidId(record.id)) {
        return failure(
          "INVALID_COLLECTION_DATA",
          `Collection "${collection}" chứa bản ghi không hợp lệ hoặc thiếu ID.`,
        );
      }

      if (seenIds.has(record.id)) {
        return failure(
          "INVALID_COLLECTION_DATA",
          `Collection "${collection}" chứa ID bị trùng: ${record.id}.`,
        );
      }
      seenIds.add(record.id);
    }

    return { ok: true, collection, records: result.records, exists: result.exists !== false };
  }

  async function persistRecord(operation, collection, id, record) {
    let result;
    try {
      if (operation === "create") result = await dataProvider.create(collection, record);
      else if (operation === "update") result = await dataProvider.update(collection, id, record);
      else result = await dataProvider.delete(collection, id);
    } catch (cause) {
      return createRepositoryError("ghi", { error: { code: "PROVIDER_ERROR", message: cause?.message } }, collection);
    }

    if (!result || result.ok !== true) {
      return createRepositoryError("ghi", { error: result?.error }, collection);
    }

    return { ok: true };
  }

  async function getAll(collection) {
    const result = await readCollection(collection);
    return result.ok ? { ok: true, records: result.records } : result;
  }

  async function getById(collection, id) {
    if (!isValidId(id)) {
      return failure("INVALID_ID", "ID phải là chuỗi không rỗng hoặc số hữu hạn.", {
        found: false,
        record: null,
      });
    }

    const result = await readCollection(collection);
    if (!result.ok) {
      return { ...result, found: false, record: null };
    }

    const record = result.records.find((item) => item.id === id) ?? null;
    return { ok: true, found: record !== null, record };
  }

  async function buildReferenceOptions(currentCollection, currentRecords, record) {
    const snapshots = {};
    const needed = new Set();
    if (currentCollection === "tasks") {
      if (record.projectId != null) needed.add("projects");
      if (record.goalId != null) needed.add("goals");
      if (record.parentTaskId != null) needed.add("tasks");
    } else if (currentCollection === "finance" && record.projectId != null) {
      needed.add("projects");
    } else if (
      currentCollection === "notes" &&
      record.linkedEntityType != null &&
      record.linkedEntityId != null
    ) {
      needed.add(record.linkedEntityType);
    }

    for (const name of needed) {
      if (!VALID_COLLECTIONS.has(name)) continue;
      if (name === currentCollection) {
        snapshots[name] = currentRecords;
        continue;
      }
      const colResult = await readCollection(name);
      if (!colResult.ok) return { ...colResult, collection: name };
      snapshots[name] = colResult.records;
    }

    return { ok: true, checkReferences: true, snapshots };
  }

  function hasTaskCycle(records, candidate) {
    if (candidate.parentTaskId == null) return false;
    const byId = new Map(records.map((item) => [item.id, item]));
    byId.set(candidate.id, candidate);
    const visited = new Set([candidate.id]);
    let parentId = candidate.parentTaskId;
    while (parentId != null) {
      if (visited.has(parentId)) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentTaskId ?? null;
    }
    return false;
  }

  function validateCycle(collection, records, candidate) {
    if (collection !== "tasks" || !hasTaskCycle(records, candidate)) return null;
    return validationFailure(collection, [{
      code: "INVALID_REFERENCE",
      path: "parentTaskId",
      message: "Quan hệ parentTaskId tạo thành chu trình task.",
      expected: "acyclic task parent chain",
      actual: "cycle",
      meta: { reason: "TASK_CYCLE" },
    }]);
  }

  async function create(collection, data) {
    const result = await readCollection(collection);
    if (!result.ok) {
      return result;
    }

    if (!isRecordObject(data)) {
      return failure("INVALID_RECORD", "Dữ liệu tạo mới phải là một object.");
    }

    let providedId;
    try {
      providedId = data.id;
    } catch {
      return failure("INVALID_RECORD", "Không thể đọc ID của bản ghi đầu vào.");
    }

    const id = providedId === undefined || providedId === null ? makeId() : providedId;
    if (!isValidId(id)) {
      return failure("INVALID_ID", "ID phải là chuỗi không rỗng hoặc số hữu hạn.");
    }

    if (result.records.some((record) => record.id === id)) {
      return failure("DUPLICATE_ID", `ID "${id}" đã tồn tại trong collection.`);
    }

    let record;
    try {
      const now = new Date().toISOString();
      record = {
        ...data,
        id,
        createdAt: data.createdAt === undefined ? now : data.createdAt,
        updatedAt: data.updatedAt === undefined ? now : data.updatedAt,
      };
    } catch {
      return failure("INVALID_RECORD", "Không thể đọc dữ liệu bản ghi đầu vào.");
    }

    const referenceOptions = await buildReferenceOptions(collection, result.records, record);
    if (!referenceOptions.ok) return referenceOptions;
    const validation = recordValidator.validateRecord(collection, record, {
      mode: "stored",
      collectionRecords: result.records,
      ...referenceOptions,
    });
    if (!validation.ok) {
      return validationFailure(collection, validation.errors);
    }
    const cycleFailure = validateCycle(collection, result.records, validation.value);
    if (cycleFailure) return cycleFailure;

    const writeResult = await persistRecord("create", collection, id, validation.value);
    return writeResult.ok ? { ok: true, record: validation.value } : writeResult;
  }

  async function update(collection, id, updates) {
    if (!isValidId(id)) {
      return failure("INVALID_ID", "ID phải là chuỗi không rỗng hoặc số hữu hạn.");
    }

    const result = await readCollection(collection);
    if (!result.ok) {
      return result;
    }

    if (!result.exists) {
      return failure(
        "COLLECTION_NOT_FOUND",
        `Collection "${collection}" chưa tồn tại.`,
      );
    }

    const index = result.records.findIndex((record) => record.id === id);
    if (index === -1) {
      return failure("RECORD_NOT_FOUND", `Không tìm thấy bản ghi có ID "${id}".`);
    }

    if (!isRecordObject(updates)) {
      return failure("INVALID_UPDATES", "Dữ liệu cập nhật phải là một object.");
    }

    const existingRecord = result.records[index];
    let candidateRecord;
    try {
      candidateRecord = {
        ...existingRecord,
        ...updates,
        updatedAt: new Date().toISOString(),
      };
    } catch {
      return failure("INVALID_UPDATES", "Không thể đọc dữ liệu cập nhật.");
    }

    const referenceOptions = await buildReferenceOptions(collection, result.records, candidateRecord);
    if (!referenceOptions.ok) return referenceOptions;
    const validation = recordValidator.validateRecord(collection, candidateRecord, {
      mode: "update",
      existingRecord,
      collectionRecords: result.records,
      ...referenceOptions,
    });
    if (!validation.ok) {
      return validationFailure(collection, validation.errors);
    }
    const candidateRecords = [...result.records];
    candidateRecords[index] = validation.value;
    const cycleFailure = validateCycle(collection, candidateRecords, validation.value);
    if (cycleFailure) return cycleFailure;

    const writeResult = await persistRecord("update", collection, id, validation.value);
    return writeResult.ok ? { ok: true, record: validation.value } : writeResult;
  }

  async function remove(collection, id) {
    if (!isValidId(id)) {
      return failure("INVALID_ID", "ID phải là chuỗi không rỗng hoặc số hữu hạn.", {
        deleted: false,
      });
    }

    const result = await readCollection(collection);
    if (!result.ok) {
      return { ...result, deleted: false };
    }

    if (!result.exists) {
      return failure(
        "COLLECTION_NOT_FOUND",
        `Collection "${collection}" chưa tồn tại.`,
        { deleted: false },
      );
    }

    const recordExists = result.records.some((record) => record.id === id);
    if (!recordExists) {
      return { ok: true, deleted: false, found: false };
    }

    const restrictions = {
      projects: [
        ["tasks", "projectId"], ["finance", "projectId"],
        ["notes", "linkedEntityId", "projects"],
      ],
      goals: [["tasks", "goalId"], ["notes", "linkedEntityId", "goals"]],
      tasks: [
        ["tasks", "parentTaskId"], ["notes", "linkedEntityId", "tasks"],
      ],
    }[collection] ?? [];
    for (const [source, field, noteType] of restrictions) {
      const sourceResult = source === collection ? result : await readCollection(source);
      if (!sourceResult.ok) return { ...sourceResult, deleted: false };
      const refs = sourceResult.records.filter((item) =>
        item[field] === id && (noteType === undefined || item.linkedEntityType === noteType),
      );
      if (refs.length) {
        return {
          ok: false,
          deleted: false,
          error: {
            code: "REFERENCE_RESTRICTED",
            message: `Không thể xóa ${collection}: còn bản ghi tham chiếu.`,
            details: { collection, id, references: [{ collection: source, field, ids: refs.map((item) => item.id) }] },
          },
        };
      }
    }

    const writeResult = await persistRecord("delete", collection, id);
    return writeResult.ok ? { ok: true, deleted: true, found: true } : writeResult;
  }

  return { getAll, getById, create, update, delete: remove };
}

/** Default application-wide repository. */
export const repository = createRepository();
