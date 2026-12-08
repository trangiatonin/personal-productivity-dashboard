import { storageService } from "../storage.js";

export const PROVIDER_COLLECTIONS = Object.freeze([
  "tasks", "habits", "goals", "notes", "finance", "projects",
]);

const COLLECTION_KEYS = new Set(PROVIDER_COLLECTIONS);

function errorResult(code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

function mapStorageError(error) {
  const code = error?.code;
  if (code === "STORAGE_UNAVAILABLE") return "PROVIDER_NOT_READY";
  if (["STORAGE_READ_FAILED", "STORAGE_REMOVE_FAILED", "STORAGE_WRITE_FAILED"].includes(code)) return "NETWORK_ERROR";
  if (["QUOTA_EXCEEDED", "SERIALIZATION_FAILED", "UNSUPPORTED_VALUE"].includes(code)) return "CONSTRAINT_VIOLATION";
  return "PROVIDER_ERROR";
}

function validId(id) {
  return (typeof id === "string" && id.trim() !== "") ||
    (typeof id === "number" && Number.isFinite(id));
}

/** LocalStorage adapter. Storage Service owns namespacing and JSON serialization. */
export function createLocalProvider(storage = storageService) {
  function read(collection) {
    if (!COLLECTION_KEYS.has(collection)) {
      return errorResult("CONSTRAINT_VIOLATION", "Collection không hợp lệ.", { collection });
    }
    let result;
    try {
      result = storage.get(`collection:${collection}`);
    } catch (error) {
      return errorResult("PROVIDER_ERROR", "Không thể đọc collection.", { cause: error?.message });
    }
    if (!result?.ok) {
      return errorResult(mapStorageError(result?.error), result?.error?.message ?? "Không thể đọc collection.", result?.error);
    }
    if (result.found === false) return { ok: true, records: [], exists: false };
    if (result.found !== true || !Array.isArray(result.value)) {
      return errorResult("PROVIDER_ERROR", "Dữ liệu collection không hợp lệ.", result);
    }
    return { ok: true, records: result.value, exists: true };
  }

  function write(collection, records) {
    let result;
    try {
      result = storage.set(`collection:${collection}`, records);
    } catch (error) {
      return errorResult("PROVIDER_ERROR", "Không thể ghi collection.", { cause: error?.message });
    }
    if (!result?.ok) return errorResult(mapStorageError(result?.error), result?.error?.message ?? "Không thể ghi collection.", result?.error);
    return { ok: true };
  }

  return {
    async getAll(collection) {
      const result = read(collection);
      return result.ok ? { ok: true, records: result.records, exists: result.exists } : result;
    },
    async getById(collection, id) {
      if (!validId(id)) return errorResult("CONSTRAINT_VIOLATION", "ID phải là chuỗi không rỗng hoặc số hữu hạn.");
      const result = read(collection);
      if (!result.ok) return result;
      const record = result.records.find((item) => item?.id === id) ?? null;
      return { ok: true, found: record !== null, record };
    },
    async create(collection, record) {
      if (!validId(record?.id)) return errorResult("CONSTRAINT_VIOLATION", "Record phải có ID hợp lệ.");
      const result = read(collection);
      if (!result.ok) return result;
      if (result.records.some((item) => item?.id === record.id)) return errorResult("DUPLICATE_ID", "ID đã tồn tại.", { id: record.id });
      const records = [...result.records, record];
      const saved = write(collection, records);
      return saved.ok ? { ok: true, record } : saved;
    },
    async update(collection, id, record) {
      if (!validId(id) || !record || typeof record !== "object" || Array.isArray(record)) return errorResult("CONSTRAINT_VIOLATION", "ID hoặc record không hợp lệ.");
      if (record.id !== undefined && record.id !== id) return errorResult("CONSTRAINT_VIOLATION", "ID record không khớp ID cần cập nhật.");
      const result = read(collection);
      if (!result.ok) return result;
      const index = result.records.findIndex((item) => item?.id === id);
      if (index < 0) return errorResult("NOT_FOUND", "Không tìm thấy record.", { id });
      const updated = record.id === undefined ? { ...record, id } : record;
      const records = [...result.records];
      records[index] = updated;
      const saved = write(collection, records);
      return saved.ok ? { ok: true, record: updated } : saved;
    },
    async delete(collection, id) {
      if (!validId(id)) return errorResult("CONSTRAINT_VIOLATION", "ID phải là chuỗi không rỗng hoặc số hữu hạn.");
      const result = read(collection);
      if (!result.ok) return result;
      const index = result.records.findIndex((item) => item?.id === id);
      if (index < 0) return { ok: true, deleted: false };
      const records = result.records.filter((_, recordIndex) => recordIndex !== index);
      const saved = write(collection, records);
      return saved.ok ? { ok: true, deleted: true } : saved;
    },
  };
}

export const localProvider = createLocalProvider();
