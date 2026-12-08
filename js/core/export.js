import { COLLECTIONS, repository as defaultRepository } from "./repository.js";

export const BACKUP_FORMAT = "personal-productivity-dashboard-backup";
export const BACKUP_VERSION = 1;

/** Read a best-effort sequential snapshot and serialize it without normalization. */
export async function createBackup(repository = defaultRepository, clock = () => new Date()) {
  const collections = {};
  for (const name of COLLECTIONS) {
    let result;
    try {
      result = await repository.getAll(name);
    } catch (cause) {
      return { ok: false, error: { code: "COLLECTION_READ_FAILED", message: `Không thể đọc collection "${name}".`, collection: name, cause } };
    }
    if (!result || result.ok !== true || !Array.isArray(result.records)) {
      return { ok: false, error: { code: "COLLECTION_READ_FAILED", message: `Không thể đọc collection "${name}".`, collection: name, cause: result } };
    }
    collections[name] = result.records;
  }

  let payload;
  try {
    payload = { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: clock().toISOString(), collections };
    const json = JSON.stringify(payload, null, 2);
    if (json === undefined) throw new TypeError("Payload cannot be serialized as JSON");
    return { ok: true, payload, json };
  } catch (cause) {
    return { ok: false, error: { code: "SERIALIZATION_FAILED", message: "Không thể chuyển dữ liệu thành JSON.", cause } };
  }
}

export function createBackupFilename(date = new Date()) {
  return `personal-productivity-backup-${date.toISOString().replace(/:/g, "-")}.json`;
}

/** Start a browser download; callers should only invoke this after a complete backup exists. */
export function downloadBackup(json, { documentRef = globalThis.document, urlApi = globalThis.URL, BlobCtor = globalThis.Blob, clock = () => new Date(), schedule = globalThis.setTimeout } = {}) {
  let objectUrl;
  let urlCreated = false;
  let anchor;
  let anchorAppended = false;
  let primaryError;
  let cleanupError;
  try {
    const blob = new BlobCtor([json], { type: "application/json;charset=utf-8" });
    objectUrl = urlApi.createObjectURL(blob);
    urlCreated = true;
    anchor = documentRef.createElement("a");
    anchor.href = objectUrl;
    anchor.download = createBackupFilename(clock());
    anchor.style.display = "none";
    documentRef.body.appendChild(anchor);
    anchorAppended = true;
    anchor.click();
  } catch (cause) {
    primaryError = cause;
    if (anchor && !anchorAppended) {
      anchorAppended = anchor.parentNode === documentRef.body || documentRef.body.contains?.(anchor) === true;
    }
  } finally {
    if (anchorAppended) {
      try {
        anchor.remove();
      } catch (cause) {
        cleanupError ??= cause;
      }
    }

    if (urlCreated) {
      try {
        schedule(() => urlApi.revokeObjectURL(objectUrl), 1000);
      } catch (cause) {
        cleanupError ??= cause;
        try {
          urlApi.revokeObjectURL(objectUrl);
        } catch (fallbackCause) {
          cleanupError ??= fallbackCause;
        }
      }
    }
  }

  const cause = primaryError ?? cleanupError;
  if (cause !== undefined) {
    return { ok: false, error: { code: "DOWNLOAD_FAILED", message: "KhÃ´ng thá»ƒ kháº»i táº¡o táº£i xuá»‘ng.", cause } };
  }
  return { ok: true, filename: anchor.download };
}
