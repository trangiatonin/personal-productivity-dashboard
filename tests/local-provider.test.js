import test from "node:test";
import assert from "node:assert/strict";
import { createLocalProvider, PROVIDER_COLLECTIONS } from "../js/core/providers/local-provider.js";
import { createStorageService } from "../js/core/storage.js";

function memoryStorage(seed = {}, options = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem(key) {
      if (options.readError) throw new Error("read failed");
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      if (options.writeError) throw new Error("write failed");
      values.set(key, value);
    },
    removeItem(key) { values.delete(key); },
  };
}

const serviceFor = (raw) => createStorageService(() => raw);

test("all provider methods return Promises", async () => {
  const provider = createLocalProvider(serviceFor(memoryStorage()));
  const calls = [provider.getAll("tasks"), provider.getById("tasks", 1), provider.create("tasks", { id: "x" }), provider.update("tasks", "x", { id: "x" }), provider.delete("tasks", "x")];
  assert.ok(calls.every((call) => call instanceof Promise));
  await Promise.all(calls);
});

test("reads missing and existing collections and preserves record fields", async () => {
  const timestamp = "2026-01-02T03:04:05.000Z";
  const record = { id: 1, title: "Task", createdAt: timestamp, updatedAt: timestamp, extra: null };
  const raw = memoryStorage({ "ppd:collection:tasks": JSON.stringify([record]) });
  const provider = createLocalProvider(serviceFor(raw));
  assert.deepEqual(await provider.getAll("tasks"), { ok: true, records: [record], exists: true });
  assert.deepEqual(await provider.getById("tasks", 1), { ok: true, found: true, record });
  assert.deepEqual(await provider.getById("tasks", "1"), { ok: true, found: false, record: null });
  assert.deepEqual(await provider.getAll("habits"), { ok: true, records: [], exists: false });
  assert.deepEqual(record.createdAt, timestamp);
});

test("create update and delete persist records without changing ID types", async () => {
  const raw = memoryStorage();
  const provider = createLocalProvider(serviceFor(raw));
  const numeric = { id: 1, createdAt: "created", updatedAt: "updated", value: "number" };
  const textual = { id: "1", createdAt: "c", updatedAt: "u", value: "string" };
  assert.deepEqual(await provider.create("tasks", numeric), { ok: true, record: numeric });
  assert.deepEqual(await provider.create("tasks", textual), { ok: true, record: textual });
  const changed = { ...numeric, value: "changed" };
  assert.deepEqual(await provider.update("tasks", 1, changed), { ok: true, record: changed });
  assert.deepEqual(JSON.parse(raw.values.get("ppd:collection:tasks")), [changed, textual]);
  assert.deepEqual(await provider.delete("tasks", 1), { ok: true, deleted: true });
  assert.deepEqual(JSON.parse(raw.values.get("ppd:collection:tasks")), [textual]);
  assert.deepEqual(await provider.delete("tasks", 9), { ok: true, deleted: false });
});

test("rejects unsupported collection names", async () => {
  const provider = createLocalProvider(serviceFor(memoryStorage()));
  for (const method of ["getAll", "getById", "create", "update", "delete"]) {
    const args = method === "getAll" ? ["unknown"] : method === "getById" || method === "delete" ? ["unknown", 1] : method === "update" ? ["unknown", 1, { id: 1 }] : ["unknown", { id: 1 }];
    const result = await provider[method](...args);
    assert.equal(result.ok, false, method);
    assert.equal(result.error.code, "CONSTRAINT_VIOLATION", method);
  }
  assert.equal(PROVIDER_COLLECTIONS.length, 6);
});

test("unavailable storage and read/write errors use provider error codes", async () => {
  const unavailable = createLocalProvider(createStorageService(() => null));
  assert.equal((await unavailable.getAll("tasks")).error.code, "PROVIDER_NOT_READY");

  const readFailure = createLocalProvider(serviceFor(memoryStorage({}, { readError: true })));
  assert.equal((await readFailure.getAll("tasks")).error.code, "NETWORK_ERROR");

  const raw = memoryStorage({}, { writeError: true });
  const writeFailure = createLocalProvider(serviceFor(raw));
  const before = [...raw.values];
  assert.equal((await writeFailure.create("tasks", { id: 1 })).error.code, "NETWORK_ERROR");
  assert.deepEqual([...raw.values], before);
});

test("failed operations do not alter stored collection data", async () => {
  const original = [{ id: "a", createdAt: "c", updatedAt: "u" }];
  const raw = memoryStorage({ "ppd:collection:tasks": JSON.stringify(original) }, { writeError: true });
  const provider = createLocalProvider(serviceFor(raw));
  const before = [...raw.values];
  assert.equal((await provider.create("tasks", original[0])).error.code, "DUPLICATE_ID");
  assert.equal((await provider.update("tasks", "missing", { id: "missing" })).error.code, "NOT_FOUND");
  assert.equal((await provider.delete("tasks", "a")).ok, false);
  assert.deepEqual([...raw.values], before);
});
