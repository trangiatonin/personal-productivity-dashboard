import { createBackup, createBackupFilename, downloadBackup } from "../js/core/export.js";
import { createStorageService } from "../js/core/storage.js";
import { createRepository } from "../js/core/repository.js";

function assert(ok, message) { if (!ok) throw new Error(message); }

export function runExportTests() {
  const results = [];
  const test = (name, fn) => { try { fn(); results.push({ name, passed: true }); } catch (error) { results.push({ name, passed: false, error: error.message }); } };
  const names = ["tasks", "habits", "goals", "notes", "finance", "projects"];
  const record = { id: 7, title: "Tiếng Việt", ref: "p-1", nullable: null };
  test("payload preserves all collections, IDs, references, nulls and Unicode", () => {
    const calls = [];
    const repo = { getAll(name) { calls.push(name); return { ok: true, records: name === "tasks" ? [record] : [] }; } };
    const result = createBackup(repo, () => new Date("2026-12-02T00:00:00.000Z"));
    assert(result.ok, "backup should succeed");
    assert(JSON.stringify(calls) === JSON.stringify(names), "reads must be sequential in collection order");
    const parsed = JSON.parse(result.json);
    assert(parsed.format === "personal-productivity-dashboard-backup" && parsed.version === 1, "format/version");
    assert(parsed.exportedAt === "2026-12-02T00:00:00.000Z", "ISO timestamp");
    assert(JSON.stringify(Object.keys(parsed.collections)) === JSON.stringify(names), "six collections");
    assert(parsed.collections.tasks[0].id === 7 && parsed.collections.tasks[0].ref === "p-1" && parsed.collections.tasks[0].nullable === null, "record preserved");
    assert(parsed.collections.tasks[0].title === "Tiếng Việt" && parsed.collections.notes.length === 0, "Unicode and empty collection");
    assert(result.json.includes("\n  \"version\""), "two space indentation");
  });
  test("read failure identifies collection and preserves repository result", () => {
    const original = { ok: false, error: { code: "STORAGE_ERROR" }, cause: { code: "STORAGE_READ_FAILED" } };
    const result = createBackup({ getAll(name) { return name === "goals" ? original : { ok: true, records: [] }; } });
    assert(!result.ok && result.error.collection === "goals" && result.error.cause === original, "structured original error");
  });
  test("serialization errors fail without producing JSON", () => {
    const circular = {}; circular.self = circular;
    const result = createBackup({ getAll() { return { ok: true, records: [circular] }; } });
    assert(!result.ok && result.error.code === "SERIALIZATION_FAILED", "serialization error returned");
  });
  test("repository backed by memory storage is read-only during export", () => {
    const store = new Map([["ppd:collection:tasks", JSON.stringify([record])]]);
    let writes = 0;
    const before = JSON.stringify([...store.entries()]);
    const storage = {
      getItem(key) { return store.get(key) ?? null; },
      setItem(key, value) { writes += 1; store.set(key, value); },
      removeItem(key) { store.delete(key); },
    };
    const result = createBackup(createRepository(createStorageService(() => storage)));
    assert(result.ok && writes === 0, "export must use reads only");
    assert(JSON.stringify([...store.entries()]) === before, "storage source must remain unchanged");
  });
  test("download uses JSON MIME, filename, anchor URL and releases object URL", () => {
    let blob, anchor, revoked;
    const result = downloadBackup("{}", {
      BlobCtor: class { constructor(parts, options) { blob = { parts, options }; } },
      urlApi: { createObjectURL() { return "blob:test"; }, revokeObjectURL(url) { revoked = url; } },
      documentRef: { body: { appendChild() {} }, createElement() { anchor = { style: {}, click() { this.clicked = true; }, remove() {} }; return anchor; } },
      clock: () => new Date("2026-12-02T00:00:00.123Z"),
      schedule(callback) { callback(); },
    });
    assert(result.ok && blob.options.type === "application/json;charset=utf-8", "JSON blob type");
    assert(anchor.href === "blob:test" && anchor.download === "personal-productivity-backup-2026-12-02T00-00-00.123Z.json" && anchor.clicked, "anchor configuration");
    assert(revoked === "blob:test" && !createBackupFilename(new Date()).includes(":"), "URL released and filename safe");
  });
  test("download success appends and removes anchor and schedules delayed URL revoke", () => {
    const dom = new Set();
    const callbacks = [];
    const revoked = [];
    let appends = 0;
    let removes = 0;
    const anchor = { style: {}, click() {}, remove() { removes += 1; dom.delete(this); } };
    const result = downloadBackup("{}", {
      BlobCtor: class {},
      urlApi: { createObjectURL() { return "blob:success"; }, revokeObjectURL(url) { revoked.push(url); } },
      documentRef: { body: { appendChild(node) { appends += 1; dom.add(node); } }, createElement() { return anchor; } },
      schedule(callback, delay) { callbacks.push({ callback, delay }); },
    });
    assert(result.ok && appends === 1 && removes === 1 && dom.size === 0, "anchor should be appended once and removed");
    assert(callbacks.length === 1 && callbacks[0].delay === 1000 && revoked.length === 0, "revoke should be scheduled after 1000ms");
    callbacks[0].callback();
    assert(JSON.stringify(revoked) === JSON.stringify(["blob:success"]), "scheduled callback should revoke the created URL");
  });
  test("click failure removes appended anchor and still schedules URL revoke", () => {
    const dom = new Set();
    const callbacks = [];
    let removes = 0;
    const anchor = { style: {}, click() { throw new Error("click failed"); }, remove() { removes += 1; dom.delete(this); } };
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:click"; }, revokeObjectURL() {} },
      documentRef: { body: { appendChild(node) { dom.add(node); } }, createElement() { return anchor; } },
      schedule(callback, delay) { callbacks.push({ callback, delay }); },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED", "click failure should be reported");
    assert(removes === 1 && dom.size === 0, "appended anchor should be removed");
    assert(callbacks.length === 1 && callbacks[0].delay === 1000, "URL cleanup should remain scheduled");
  });
  test("anchor removal failure does not block URL scheduling", () => {
    const callbacks = [];
    let removes = 0;
    const removeError = new Error("remove failed");
    const anchor = { style: {}, click() {}, remove() { removes += 1; throw removeError; } };
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:remove"; }, revokeObjectURL() {} },
      documentRef: { body: { appendChild() {} }, createElement() { return anchor; } },
      schedule(callback, delay) { callbacks.push({ callback, delay }); },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && result.error.cause === removeError, "remove error should be returned when it is primary");
    assert(removes === 1 && callbacks.length === 1 && callbacks[0].delay === 1000, "remove attempted and URL cleanup scheduled");
  });
  test("click error remains the cause when anchor removal and URL fallback also fail", () => {
    const clickError = new Error("click failed first");
    const removeError = new Error("remove failed");
    const schedulerError = new Error("scheduler failed");
    const anchor = { style: {}, click() { throw clickError; }, remove() { throw removeError; } };
    let fallbackRevokes = 0;
    const result = downloadBackup("{}", {
      BlobCtor: class {},
      urlApi: { createObjectURL() { return "blob:cleanup-errors"; }, revokeObjectURL() { fallbackRevokes += 1; throw new Error("revoke failed"); } },
      documentRef: { body: { appendChild() {} }, createElement() { return anchor; } },
      schedule() { throw schedulerError; },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && result.error.cause === clickError, "primary click error should be preserved over cleanup errors");
    assert(fallbackRevokes === 1, "failed scheduler should still attempt direct revoke");
  });
  test("scheduler failure revokes URL directly and still removes anchor", () => {
    const dom = new Set();
    const revoked = [];
    let removes = 0;
    const anchor = { style: {}, click() {}, remove() { removes += 1; dom.delete(this); } };
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:scheduler"; }, revokeObjectURL(url) { revoked.push(url); } },
      documentRef: { body: { appendChild(node) { dom.add(node); } }, createElement() { return anchor; } },
      schedule() { throw new Error("scheduler failed"); },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED", "scheduler failure should be reported");
    assert(removes === 1 && dom.size === 0 && JSON.stringify(revoked) === JSON.stringify(["blob:scheduler"]), "anchor removed and fallback revoke attempted");
  });
  test("Blob construction failure creates no URL or anchor", () => {
    let creates = 0;
    let elements = 0;
    const result = downloadBackup("{}", {
      BlobCtor: class { constructor() { throw new Error("blob failed"); } },
      urlApi: { createObjectURL() { creates += 1; } },
      documentRef: { body: { appendChild() {} }, createElement() { elements += 1; } },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && creates === 0 && elements === 0, "no URL or anchor after Blob failure");
  });
  test("createObjectURL failure creates no anchor and never revokes", () => {
    let elements = 0;
    let revokes = 0;
    const result = downloadBackup("{}", {
      BlobCtor: class {},
      urlApi: { createObjectURL() { throw new Error("URL failed"); }, revokeObjectURL() { revokes += 1; } },
      documentRef: { body: { appendChild() {} }, createElement() { elements += 1; } },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && elements === 0 && revokes === 0, "no anchor or revoke without a URL");
  });
  test("createElement failure still schedules cleanup for created URL", () => {
    const callbacks = [];
    let appends = 0;
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:no-element"; }, revokeObjectURL() {} },
      documentRef: { body: { appendChild() { appends += 1; } }, createElement() { throw new Error("element failed"); } },
      schedule(callback, delay) { callbacks.push({ callback, delay }); },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && appends === 0, "element error should fail before append");
    assert(callbacks.length === 1 && callbacks[0].delay === 1000, "created URL should still be scheduled for revoke");
  });
  test("appendChild failure cleans URL and preserves its error over cleanup failures", () => {
    const appendError = new Error("append failed");
    const removeError = new Error("remove also failed");
    const callbacks = [];
    let removes = 0;
    const anchor = { style: {}, click() {}, remove() { removes += 1; throw removeError; } };
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:append"; }, revokeObjectURL() {} },
      documentRef: { body: { appendChild() { throw appendError; } }, createElement() { return anchor; } },
      schedule(callback, delay) { callbacks.push({ callback, delay }); },
    });
    assert(!result.ok && result.error.code === "DOWNLOAD_FAILED" && result.error.cause === appendError, "original append error should be preserved");
    assert(removes === 0 && callbacks.length === 1 && callbacks[0].delay === 1000, "unappended anchor is left alone and URL cleanup is scheduled");
  });
  test("partial append followed by an error still removes the anchor", () => {
    const dom = new Set();
    const appendError = new Error("append failed after insertion");
    let removes = 0;
    const anchor = {
      style: {}, click() {},
      remove() { removes += 1; dom.delete(this); this.parentNode = null; },
    };
    const result = downloadBackup("{}", {
      BlobCtor: class {}, urlApi: { createObjectURL() { return "blob:partial"; }, revokeObjectURL() {} },
      documentRef: {
        body: {
          appendChild(node) { dom.add(node); node.parentNode = this; throw appendError; },
          contains(node) { return dom.has(node); },
        },
        createElement() { return anchor; },
      },
      schedule() {},
    });
    assert(!result.ok && result.error.cause === appendError, "partial append error should be preserved");
    assert(removes === 1 && dom.size === 0, "partially appended anchor should be removed");
  });
  return { total: results.length, passed: results.filter((x) => x.passed).length, failed: results.filter((x) => !x.passed).length, results };
}
