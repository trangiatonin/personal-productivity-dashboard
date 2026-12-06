/** Prefix applied to every key managed by this service. */
export const STORAGE_PREFIX = "ppd:";

const QUOTA_ERROR_NAMES = new Set([
  "QuotaExceededError",
  "NS_ERROR_DOM_QUOTA_REACHED",
]);

function failure(code, message, details = {}) {
  return {
    ok: false,
    ...details,
    error: { code, message },
  };
}

function storageError(error, fallbackCode, fallbackMessage) {
  if (
    QUOTA_ERROR_NAMES.has(error?.name) ||
    error?.code === 22 ||
    error?.code === 1014
  ) {
    return {
      code: "QUOTA_EXCEEDED",
      message: "Không còn đủ dung lượng LocalStorage để lưu dữ liệu.",
    };
  }

  return {
    code: fallbackCode,
    message: fallbackMessage,
  };
}

function normalizeKey(key) {
  if (typeof key !== "string" || key.trim() === "") {
    return null;
  }

  const normalizedKey = key.trim();
  return normalizedKey.startsWith(STORAGE_PREFIX)
    ? normalizedKey
    : `${STORAGE_PREFIX}${normalizedKey}`;
}

/**
 * Create a namespaced LocalStorage service.
 * The provider is injectable so callers can handle unavailable storage safely
 * and tests can supply a controlled Storage-compatible implementation.
 */
export function createStorageService(storageProvider = () => globalThis.localStorage) {
  function getStorage() {
    try {
      const storage = storageProvider();
      if (
        !storage ||
        typeof storage.getItem !== "function" ||
        typeof storage.setItem !== "function" ||
        typeof storage.removeItem !== "function"
      ) {
        return {
          ok: false,
          error: {
            code: "STORAGE_UNAVAILABLE",
            message: "LocalStorage không khả dụng trong môi trường hiện tại.",
          },
        };
      }

      return { ok: true, storage };
    } catch {
      return {
        ok: false,
        error: {
          code: "STORAGE_UNAVAILABLE",
          message: "Không thể truy cập LocalStorage trong môi trường hiện tại.",
        },
      };
    }
  }

  function get(key) {
    const storageKey = normalizeKey(key);
    if (!storageKey) {
      return failure("INVALID_KEY", "Khóa lưu trữ phải là chuỗi không rỗng.", {
        found: false,
      });
    }

    const result = getStorage();
    if (!result.ok) {
      return failure(result.error.code, result.error.message, { found: false });
    }

    let rawValue;
    try {
      rawValue = result.storage.getItem(storageKey);
    } catch {
      return failure("STORAGE_READ_FAILED", "Không thể đọc dữ liệu từ LocalStorage.", {
        found: false,
      });
    }

    if (rawValue === null) {
      return { ok: true, found: false, value: null };
    }

    try {
      return { ok: true, found: true, value: JSON.parse(rawValue) };
    } catch {
      return failure("INVALID_JSON", "Dữ liệu lưu trữ không phải JSON hợp lệ.", {
        found: true,
      });
    }
  }

  function set(key, value) {
    const storageKey = normalizeKey(key);
    if (!storageKey) {
      return failure("INVALID_KEY", "Khóa lưu trữ phải là chuỗi không rỗng.");
    }

    let serializedValue;
    try {
      serializedValue = JSON.stringify(value);
    } catch {
      return failure(
        "SERIALIZATION_FAILED",
        "Không thể chuyển dữ liệu thành JSON để lưu.",
      );
    }

    if (serializedValue === undefined) {
      return failure(
        "UNSUPPORTED_VALUE",
        "Giá trị này không thể được biểu diễn bằng JSON.",
      );
    }

    const result = getStorage();
    if (!result.ok) {
      return failure(result.error.code, result.error.message);
    }

    try {
      result.storage.setItem(storageKey, serializedValue);
      return { ok: true };
    } catch (error) {
      const issue = storageError(
        error,
        "STORAGE_WRITE_FAILED",
        "Không thể ghi dữ liệu vào LocalStorage.",
      );
      return failure(issue.code, issue.message);
    }
  }

  function remove(key) {
    const storageKey = normalizeKey(key);
    if (!storageKey) {
      return failure("INVALID_KEY", "Khóa lưu trữ phải là chuỗi không rỗng.", {
        removed: false,
      });
    }

    const result = getStorage();
    if (!result.ok) {
      return failure(result.error.code, result.error.message, { removed: false });
    }

    try {
      const existed = result.storage.getItem(storageKey) !== null;
      result.storage.removeItem(storageKey);
      return { ok: true, removed: existed };
    } catch {
      return failure("STORAGE_REMOVE_FAILED", "Không thể xóa dữ liệu khỏi LocalStorage.", {
        removed: false,
      });
    }
  }

  function has(key) {
    const storageKey = normalizeKey(key);
    if (!storageKey) {
      return failure("INVALID_KEY", "Khóa lưu trữ phải là chuỗi không rỗng.", {
        exists: false,
      });
    }

    const result = getStorage();
    if (!result.ok) {
      return failure(result.error.code, result.error.message, { exists: false });
    }

    try {
      return { ok: true, exists: result.storage.getItem(storageKey) !== null };
    } catch {
      return failure("STORAGE_READ_FAILED", "Không thể kiểm tra dữ liệu trong LocalStorage.", {
        exists: false,
      });
    }
  }

  function isAvailable() {
    const result = getStorage();
    if (!result.ok) {
      return failure(result.error.code, result.error.message, { available: false });
    }

    const probeKey = `${STORAGE_PREFIX}__availability_probe__:${Date.now()}:${Math.random()}`;
    const probeValue = "available";

    try {
      result.storage.setItem(probeKey, probeValue);
      const canRead = result.storage.getItem(probeKey) === probeValue;
      result.storage.removeItem(probeKey);

      if (!canRead) {
        return failure(
          "STORAGE_UNAVAILABLE",
          "LocalStorage không thể xác nhận thao tác đọc và ghi.",
          { available: false },
        );
      }

      return { ok: true, available: true };
    } catch (error) {
      try {
        result.storage.removeItem(probeKey);
      } catch {
        // Keep the original availability error; cleanup is best-effort only.
      }

      const issue = storageError(
        error,
        "STORAGE_UNAVAILABLE",
        "LocalStorage không thể đọc hoặc ghi dữ liệu.",
      );
      return failure(issue.code, issue.message, { available: false });
    }
  }

  return { get, set, remove, has, isAvailable };
}

/** Default application-wide storage service. */
export const storageService = createStorageService();
