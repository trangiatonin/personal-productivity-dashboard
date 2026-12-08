import {
  createValidator,
  validator,
  VALID_COLLECTIONS,
  TASK_STATUSES,
  TASK_PRIORITIES,
  GOAL_PROJECT_STATUSES,
  FINANCE_TYPES,
  VALIDATION_ERROR_CODES,
  UNSPECIFIED_SUBSCHEMAS,
} from "../js/core/validation.js";
import { createStorageService } from "../js/core/storage.js";
import { createRepository } from "../js/core/repository.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(message || "Assertion failed");
  }
}

function assertEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `${message || "Expected equality"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertDeepEqual(actual, expected, message) {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${message || "Expected deep equality"}:\n  expected: ${expectedJson}\n  actual:   ${actualJson}`,
    );
  }
}

function createMemoryStorage(initial = {}, options = {}) {
  const store = new Map(Object.entries(initial));
  let setCalls = 0;

  return {
    get setCalls() {
      return setCalls;
    },
    resetSetCalls() {
      setCalls = 0;
    },
    snapshot() {
      return Object.fromEntries(store.entries());
    },
    getItem(key) {
      if (options.throwOnGet || options.throwOnGetKey === key) {
        throw new Error("Simulated read error");
      }
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      setCalls += 1;
      if (options.quotaExceeded) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      if (options.throwOnSet) {
        throw new Error("Simulated write error");
      }
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function makeFixtures() {
  const now = "2026-12-02T06:00:00.000Z";
  return {
    tasks: {
      id: "task-1",
      createdAt: now,
      updatedAt: now,
      title: "Hoàn thành tài liệu kiến trúc",
      description: "",
      status: "todo",
      priority: "medium",
      dueAt: null,
      startAt: null,
      completedAt: null,
      projectId: null,
      goalId: null,
      parentTaskId: null,
    },
    habits: {
      id: "habit-1",
      createdAt: now,
      updatedAt: now,
      name: "Đọc sách mỗi ngày",
      description: "",
      unit: "trang",
      isArchived: false,
      startDate: "2026-12-01",
      endDate: null,
      schedule: { type: "daily" },
      target: { value: 20 },
    },
    goals: {
      id: "goal-1",
      createdAt: now,
      updatedAt: now,
      title: "Tiết kiệm quỹ dự phòng",
      description: "",
      status: "active",
      targetValue: 50000000,
      currentValue: 10000000,
      unit: "VND",
      startDate: "2026-01-01",
      targetDate: "2026-12-31",
      completedAt: null,
    },
    notes: {
      id: "note-1",
      createdAt: now,
      updatedAt: now,
      title: "Ghi chú cuộc họp",
      content: "Nội dung tiếng Việt có dấu 🚀",
      tags: ["work", "planning"],
      isPinned: true,
      linkedEntityType: null,
      linkedEntityId: null,
    },
    finance: {
      id: "fin-1",
      createdAt: now,
      updatedAt: now,
      type: "expense",
      amountMinor: 150000,
      currency: "VND",
      categoryId: null,
      description: "Cà phê làm việc",
      occurredAt: now,
      projectId: null,
    },
    projects: {
      id: "proj-1",
      createdAt: now,
      updatedAt: now,
      name: "Personal Productivity Dashboard",
      description: "",
      status: "active",
      startDate: "2026-11-01",
      targetDate: null,
      completedAt: null,
      color: null,
    },
  };
}

function stripSystemFields(record) {
  const { id, createdAt, updatedAt, ...rest } = record;
  void id;
  void createdAt;
  void updatedAt;
  return rest;
}

export async function runValidationTests() {
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, error: error.message });
    }
  }

  await test("Repository public CRUD methods always return Promises", async () => {
    const repo = createRepository({
      async getAll() { return { ok: true, records: [], exists: false }; },
      async create() { return { ok: true }; },
      async update() { return { ok: true }; },
      async delete() { return { ok: true }; },
    });
    const calls = [repo.getAll("tasks"), repo.getById("tasks", 1), repo.create("tasks", null), repo.update("tasks", 1, null), repo.delete("tasks", 1)];
    assert(calls.every((call) => call instanceof Promise), "all CRUD methods must return Promises");
    await Promise.all(calls);
  });

  await test("Repository normalizes rejected provider reads and writes without hiding failures", async () => {
    let writes = 0;
    const readFailure = createRepository({ async getAll() { throw new Error("offline"); } });
    const read = await readFailure.getAll("tasks");
    assert(!read.ok && read.error.code === "STORAGE_ERROR", "provider rejection must be surfaced as an error");
    const writeFailure = createRepository({
      async getAll() { return { ok: true, records: [], exists: true }; },
      async create() { writes += 1; return { ok: false, error: { code: "NETWORK_ERROR", message: "offline" } }; },
    }, { validator: { validateRecord(_collection, record) { return record.title === "" ? { ok: false, errors: [{ path: "title" }] } : { ok: true, value: record, errors: [] }; } } });
    const invalid = await writeFailure.create("tasks", { id: "invalid-title", title: "" });
    assert(!invalid.ok, "invalid data must fail before provider write");
    assertEqual(writes, 0, "validation failure must not call provider write");
    const valid = await writeFailure.create("tasks", { id: "valid", title: "Task" });
    assert(!valid.ok && valid.error.code === "STORAGE_ERROR", "provider write error must remain visible");
    assertEqual(writes, 1, "validated data should reach provider once");
  });

  // --- Valid cases ---
  await test("Valid stored & create records for all 6 collections", async () => {
    const fixtures = makeFixtures();
    for (const collection of VALID_COLLECTIONS) {
      const storedResult = validator.validateRecord(
        collection,
        fixtures[collection],
        { mode: "stored" },
      );
      assert(
        storedResult.ok === true && storedResult.errors.length === 0,
        `${collection} stored should pass: ${JSON.stringify(storedResult.errors)}`,
      );
      assertDeepEqual(storedResult.value, fixtures[collection], `${collection} normalized`);

      const createInput = stripSystemFields(fixtures[collection]);
      const createResult = validator.validateRecord(collection, createInput, {
        mode: "create",
      });
      assert(
        createResult.ok === true && createResult.errors.length === 0,
        `${collection} create should pass: ${JSON.stringify(createResult.errors)}`,
      );
      assert(!("id" in createResult.value), "validator must not synthesize id");
      assert(!("createdAt" in createResult.value), "validator must not synthesize createdAt");
    }
  });

  await test("All approved enums are accepted", async () => {
    const fixtures = makeFixtures();
    for (const status of TASK_STATUSES) {
      const res = validator.validateRecord(
        "tasks",
        { ...fixtures.tasks, status },
        { mode: "stored" },
      );
      assert(res.ok, `task status ${status} should pass`);
    }
    for (const priority of TASK_PRIORITIES) {
      const res = validator.validateRecord(
        "tasks",
        { ...fixtures.tasks, priority },
        { mode: "stored" },
      );
      assert(res.ok, `task priority ${priority} should pass`);
    }
    for (const status of GOAL_PROJECT_STATUSES) {
      assert(
        validator.validateRecord("goals", { ...fixtures.goals, status }, { mode: "stored" }).ok,
        `goal status ${status} should pass`,
      );
      assert(
        validator.validateRecord("projects", { ...fixtures.projects, status }, { mode: "stored" }).ok,
        `project status ${status} should pass`,
      );
    }
    for (const type of FINANCE_TYPES) {
      assert(
        validator.validateRecord("finance", { ...fixtures.finance, type }, { mode: "stored" }).ok,
        `finance type ${type} should pass`,
      );
    }
  });

  await test("Valid leap-year calendar date, non-UTC offset timestamp, and optional nulls", async () => {
    const fixtures = makeFixtures();
    const habitRes = validator.validateRecord(
      "habits",
      { ...fixtures.habits, startDate: "2024-02-29", endDate: "2024-12-31" },
      { mode: "stored" },
    );
    assert(habitRes.ok, "2024-02-29 should be accepted as valid leap date");

    const finRes = validator.validateRecord(
      "finance",
      { ...fixtures.finance, occurredAt: "2026-12-02T06:00:00+07:00" },
      { mode: "stored" },
    );
    assert(finRes.ok, "timestamp with +07:00 offset should be accepted");

    const goalRes = validator.validateRecord(
      "goals",
      {
        ...fixtures.goals,
        targetValue: null,
        currentValue: null,
        unit: null,
        startDate: null,
        targetDate: null,
        completedAt: null,
      },
      { mode: "stored" },
    );
    assert(goalRes.ok, "nullable goal fields accept null");
  });

  await test("Valid cross-collection references and valid collection batch", async () => {
    const fixtures = makeFixtures();
    const snapshots = {
      projects: [fixtures.projects],
      goals: [fixtures.goals],
      tasks: [{ ...fixtures.tasks, id: "parent-1" }],
    };

    const taskRes = validator.validateRecord(
      "tasks",
      {
        ...fixtures.tasks,
        projectId: "proj-1",
        goalId: "goal-1",
        parentTaskId: "parent-1",
      },
      { mode: "stored", checkReferences: true, snapshots },
    );
    assert(taskRes.ok, `task references should pass: ${JSON.stringify(taskRes.errors)}`);

    const finRes = validator.validateRecord(
      "finance",
      { ...fixtures.finance, projectId: "proj-1" },
      { mode: "stored", checkReferences: true, snapshots },
    );
    assert(finRes.ok, "finance project reference should pass");

    const noteRes = validator.validateRecord(
      "notes",
      {
        ...fixtures.notes,
        linkedEntityType: "tasks",
        linkedEntityId: "parent-1",
      },
      { mode: "stored", checkReferences: true, snapshots },
    );
    assert(noteRes.ok, "note linked to tasks entity should pass");

    const batchRes = validator.validateCollection(
      "tasks",
      [fixtures.tasks, { ...fixtures.tasks, id: "task-2" }],
    );
    assert(batchRes.ok && batchRes.value.length === 2, "valid collection should pass");
  });

  await test("Update mode preserves immutable id/createdAt and validates merged patch", async () => {
    const fixtures = makeFixtures();
    const res = validator.validateRecord(
      "tasks",
      { title: "Tiêu đề đã cập nhật", status: "in_progress" },
      { mode: "update", existingRecord: fixtures.tasks },
    );
    assert(res.ok, `update patch should pass: ${JSON.stringify(res.errors)}`);
    assertEqual(res.value.id, fixtures.tasks.id, "id stays intact");
    assertEqual(res.value.title, "Tiêu đề đã cập nhật", "title updated");
  });

  // --- Invalid cases ---
  await test("Rejects invalid collection and non-plain-object records", async () => {
    const colRes = validator.validateRecord("unknown", {});
    assert(!colRes.ok && colRes.errors[0].code === VALIDATION_ERROR_CODES.INVALID_COLLECTION);

    for (const bad of [null, undefined, [], "text", 42, true, new Date()]) {
      const res = validator.validateRecord("tasks", bad);
      assert(!res.ok && res.errors[0].code === VALIDATION_ERROR_CODES.INVALID_RECORD);
    }
  });

  await test("Rejects missing required fields, whitespace-only titles/names, and wrong types", async () => {
    const fixtures = makeFixtures();
    const res = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, title: "   ", description: 123, status: "bad", priority: true },
      { mode: "stored" },
    );
    assert(!res.ok);
    const byPath = Object.fromEntries(res.errors.map((e) => [e.path, e.code]));
    assertEqual(byPath.title, VALIDATION_ERROR_CODES.REQUIRED);
    assertEqual(byPath.description, VALIDATION_ERROR_CODES.INVALID_TYPE);
    assertEqual(byPath.status, VALIDATION_ERROR_CODES.INVALID_ENUM);
    assertEqual(byPath.priority, VALIDATION_ERROR_CODES.INVALID_TYPE);
  });

  await test("Rejects invalid calendar dates, nonexistent leap dates, and timezone-less timestamps", async () => {
    const fixtures = makeFixtures();
    for (const badDate of ["2023-02-29", "2026-04-31", "2026-13-01", "2026/12/01", "2026-12-01T00:00:00Z"]) {
      const res = validator.validateRecord(
        "habits",
        { ...fixtures.habits, startDate: badDate },
        { mode: "stored" },
      );
      assert(!res.ok && res.errors.some((e) => e.path === "startDate" && e.code === VALIDATION_ERROR_CODES.INVALID_FORMAT), `date ${badDate} must fail`);
    }

    for (const badTs of ["2026-12-02T06:00:00", "2026-02-30T10:00:00Z", "not-a-timestamp"]) {
      const res = validator.validateRecord(
        "finance",
        { ...fixtures.finance, occurredAt: badTs },
        { mode: "stored" },
      );
      assert(!res.ok && res.errors.some((e) => e.path === "occurredAt" && e.code === VALIDATION_ERROR_CODES.INVALID_FORMAT), `timestamp ${badTs} must fail`);
    }
  });

  await test("Rejects invalid finance.amountMinor edge values", async () => {
    const fixtures = makeFixtures();
    for (const badAmount of [0, -100, 12.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "100"]) {
      const res = validator.validateRecord(
        "finance",
        { ...fixtures.finance, amountMinor: badAmount },
        { mode: "stored" },
      );
      assert(!res.ok, `amountMinor=${String(badAmount)} must fail`);
    }
  });

  await test("Rejects blank IDs, detects duplicates, and rejects unknown fields", async () => {
    const fixtures = makeFixtures();
    const res1 = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, id: "   ", extraField: "oops" },
      { mode: "stored" },
    );
    assert(!res1.ok);
    const codes = Object.fromEntries(res1.errors.map((e) => [e.path, e.code]));
    assertEqual(codes.id, VALIDATION_ERROR_CODES.REQUIRED);
    assertEqual(codes.extraField, VALIDATION_ERROR_CODES.UNKNOWN_FIELD);

    const batchRes = validator.validateCollection("tasks", [
      fixtures.tasks,
      { ...fixtures.tasks },
    ]);
    assert(!batchRes.ok);
    assert(batchRes.errors.some((e) => e.path === "[1].id" && e.code === VALIDATION_ERROR_CODES.DUPLICATE_ID));
  });

  await test("Accepts finite numeric IDs and rejects invalid numeric/string IDs", async () => {
    const fixtures = makeFixtures();
    for (const id of [1, 0, -1, 1.25]) {
      const result = validator.validateRecord("tasks", { ...fixtures.tasks, id }, { mode: "stored" });
      assert(result.ok, `finite numeric ID ${id} should pass: ${JSON.stringify(result.errors)}`);
      assertEqual(result.value.id, id, "numeric ID must not be coerced");
    }

    for (const id of [NaN, Infinity, -Infinity, "", "   ", null, undefined]) {
      const result = validator.validateRecord("tasks", { ...fixtures.tasks, id }, { mode: "stored" });
      assert(!result.ok, `invalid ID ${String(id)} must fail`);
    }

    const stringOne = validator.validateRecord("tasks", { ...fixtures.tasks, id: "1" }, { mode: "stored" });
    const numberOne = validator.validateRecord("tasks", { ...fixtures.tasks, id: 1 }, { mode: "stored" });
    assert(stringOne.ok && numberOne.ok);
    assertEqual(stringOne.value.id, "1");
    assertEqual(numberOne.value.id, 1);

    const paddedString = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, id: " task-1 " },
      { mode: "stored" },
    );
    assert(paddedString.ok, "non-empty ID strings should be checked after trim without coercion");
    assertEqual(paddedString.value.id, " task-1 ", "ID string must not be trimmed or rewritten");
  });

  await test("Detects duplicate numeric IDs while keeping number and string IDs distinct", async () => {
    const fixtures = makeFixtures();
    const numericDuplicate = validator.validateCollection("tasks", [
      { ...fixtures.tasks, id: 7 },
      { ...fixtures.tasks, id: 7 },
    ]);
    assert(!numericDuplicate.ok);
    assert(numericDuplicate.items[1].errors.some((e) => e.code === VALIDATION_ERROR_CODES.DUPLICATE_ID));

    const mixedTypes = validator.validateCollection("tasks", [
      { ...fixtures.tasks, id: 1 },
      { ...fixtures.tasks, id: "1" },
    ]);
    assert(mixedTypes.ok, "numeric 1 and string \"1\" are distinct IDs");
  });

  await test("Rejects immutable id and createdAt changes during update", async () => {
    const fixtures = makeFixtures();
    const res = validator.validateRecord(
      "tasks",
      { id: "task-2", createdAt: "2025-01-01T00:00:00.000Z" },
      { mode: "update", existingRecord: fixtures.tasks },
    );
    assert(!res.ok);
    const codes = Object.fromEntries(res.errors.map((e) => [e.path, e.code]));
    assertEqual(codes.id, VALIDATION_ERROR_CODES.IMMUTABLE_FIELD);
    assertEqual(codes.createdAt, VALIDATION_ERROR_CODES.IMMUTABLE_FIELD);
  });

  await test("Rejects asymmetric note link fields and invalid/missing references", async () => {
    const fixtures = makeFixtures();
    const half1 = validator.validateRecord(
      "notes",
      { ...fixtures.notes, linkedEntityType: "tasks", linkedEntityId: null },
      { mode: "stored" },
    );
    assert(!half1.ok && half1.errors[0].code === VALIDATION_ERROR_CODES.INVALID_REFERENCE);

    const half2 = validator.validateRecord(
      "notes",
      { ...fixtures.notes, linkedEntityType: null, linkedEntityId: "task-1" },
      { mode: "stored" },
    );
    assert(!half2.ok && half2.errors[0].code === VALIDATION_ERROR_CODES.INVALID_REFERENCE);

    const selfRef = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, parentTaskId: "task-1" },
      { mode: "stored", checkReferences: true, snapshots: { tasks: [fixtures.tasks] } },
    );
    assert(!selfRef.ok && selfRef.errors[0].code === VALIDATION_ERROR_CODES.INVALID_REFERENCE);

    const missingRef = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, projectId: "missing-proj" },
      { mode: "stored", checkReferences: true, snapshots: { projects: [] } },
    );
    assert(!missingRef.ok && missingRef.errors[0].code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND);

    const missingSnapshot = validator.validateRecord(
      "tasks",
      { ...fixtures.tasks, projectId: "proj-1" },
      { mode: "stored", checkReferences: true },
    );
    assert(!missingSnapshot.ok && missingSnapshot.errors[0].code === VALIDATION_ERROR_CODES.INVALID_REFERENCE);

    const unspecNoteType = validator.validateRecord(
      "notes",
      { ...fixtures.notes, linkedEntityType: "customEntity", linkedEntityId: "c-1" },
      { mode: "stored", checkReferences: true, snapshots: {} },
    );
    assert(!unspecNoteType.ok && unspecNoteType.errors[0].code === VALIDATION_ERROR_CODES.INVALID_REFERENCE);
  });

  await test("Validates habits schedule/target as plain JSON-safe objects without inventing sub-rules", async () => {
    const fixtures = makeFixtures();
    assert(UNSPECIFIED_SUBSCHEMAS["habits.schedule"]);
    assert(UNSPECIFIED_SUBSCHEMAS["habits.target"]);
    assert(UNSPECIFIED_SUBSCHEMAS["notes.linkedEntityType"]);
    assert(UNSPECIFIED_SUBSCHEMAS["finance.currency"]);

    const badType = validator.validateRecord(
      "habits",
      { ...fixtures.habits, schedule: "daily", target: [1] },
      { mode: "stored" },
    );
    assert(!badType.ok);
    const byPath = Object.fromEntries(badType.errors.map((e) => [e.path, e.code]));
    assertEqual(byPath.schedule, VALIDATION_ERROR_CODES.INVALID_TYPE);
    assertEqual(byPath.target, VALIDATION_ERROR_CODES.INVALID_TYPE);

    const nonJsonInside = validator.validateRecord(
      "habits",
      { ...fixtures.habits, schedule: { count: NaN }, target: { fn: () => {} } },
      { mode: "stored" },
    );
    assert(!nonJsonInside.ok);
    assert(nonJsonInside.errors.some((e) => e.path === "schedule.count" && e.code === VALIDATION_ERROR_CODES.OUT_OF_RANGE));
    assert(nonJsonInside.errors.some((e) => e.path === "target.fn" && e.code === VALIDATION_ERROR_CODES.INVALID_TYPE));
  });

  // --- Boundary cases ---
  await test("Handles Unicode/emoji, tags edge cases, goal -0/decimals, undefined vs null, and deterministic error sorting", async () => {
    const fixtures = makeFixtures();
    const goalRes = validator.validateRecord(
      "goals",
      {
        ...fixtures.goals,
        title: "Mục tiêu 🎯 2026",
        targetValue: 1e12,
        currentValue: -0,
      },
      { mode: "stored" },
    );
    assert(goalRes.ok && Object.is(goalRes.value.currentValue, 0), "-0 normalized to 0");

    const emptyTags = validator.validateRecord(
      "notes",
      { ...fixtures.notes, tags: ["dup", "dup"] },
      { mode: "stored" },
    );
    assert(emptyTags.ok);

    const badTagItem = validator.validateRecord(
      "notes",
      { ...fixtures.notes, tags: ["ok", "   "] },
      { mode: "stored" },
    );
    assert(!badTagItem.ok && badTagItem.errors[0].path === "tags[1]");

    const undefField = validator.validateRecord(
      "tasks",
      { ...stripSystemFields(fixtures.tasks), dueAt: undefined },
      { mode: "create" },
    );
    assert(!undefField.ok && undefField.errors[0].path === "dueAt" && undefField.errors[0].code === VALIDATION_ERROR_CODES.REQUIRED);

    // Deterministic error ordering regardless of property insertion order
    const orderA = validator.validateRecord(
      "tasks",
      { priority: "x", title: "", status: "y", unknownZ: 1, unknownA: 2 },
      { mode: "create" },
    );
    const orderB = validator.validateRecord(
      "tasks",
      { unknownA: 2, status: "y", unknownZ: 1, title: "", priority: "x" },
      { mode: "create" },
    );
    assertDeepEqual(orderA.errors, orderB.errors, "error order must be deterministic");
  });

  await test("Does not mutate caller input or expose sensitive values in errors", async () => {
    const fixtures = makeFixtures();
    const input = { ...fixtures.notes, content: "Bí mật tài khoản ngân hàng 9999", tags: ["a"], isPinned: "yes" };
    const snapshotBefore = JSON.stringify(input);
    const res = validator.validateRecord("notes", input, { mode: "stored" });
    assert(!res.ok);
    assertEqual(JSON.stringify(input), snapshotBefore, "input must not be mutated");
    assert(!JSON.stringify(res.errors).includes("9999"), "sensitive content must not appear in error details");
  });

  // --- Repository integration tests ---
  await test("Repository create & update block invalid records without calling writeCollection", async () => {
    const fixtures = makeFixtures();
    const rawStorage = createMemoryStorage();
    const storage = createStorageService(() => rawStorage);
    const repo = createRepository(storage);

    const badCreate = await repo.create("tasks", {
      ...stripSystemFields(fixtures.tasks),
      title: "   ",
    });
    assert(!badCreate.ok);
    assertEqual(badCreate.error.code, "VALIDATION_FAILED");
    assertEqual(badCreate.error.details.collection, "tasks");
    assert(Array.isArray(badCreate.error.details.errors) && badCreate.error.details.errors.length > 0);
    assertEqual(rawStorage.setCalls, 0, "invalid create must not write to storage");

    const goodCreate = await repo.create("tasks", stripSystemFields(fixtures.tasks));
    assert(goodCreate.ok, `valid create should succeed: ${JSON.stringify(goodCreate.error)}`);
    assertEqual(rawStorage.setCalls, 1);

    rawStorage.resetSetCalls();
    const badUpdate = await repo.update("tasks", goodCreate.record.id, {
      id: "tampered-id",
      status: "invalid_status",
    });
    assert(!badUpdate.ok);
    assertEqual(badUpdate.error.code, "VALIDATION_FAILED");
    assertEqual(rawStorage.setCalls, 0, "invalid update must not write to storage");
    assert(badUpdate.error.details.errors.some((e) => e.path === "id" && e.code === VALIDATION_ERROR_CODES.IMMUTABLE_FIELD));

    const readBack = await repo.getById("tasks", goodCreate.record.id);
    assert(readBack.ok && readBack.found && readBack.record.title === fixtures.tasks.title);
  });

  await test("Repository preserves legacy storage error handling and does not silently mutate legacy reads", async () => {
    // Corrupted JSON stays INVALID_COLLECTION_DATA
    const badJsonStorage = createMemoryStorage({ "ppd:collection:tasks": "{broken json" });
    const badJsonRepo = createRepository(createStorageService(() => badJsonStorage));
    const readCorrupt = await badJsonRepo.getAll("tasks");
    assert(!readCorrupt.ok && readCorrupt.error.code === "INVALID_COLLECTION_DATA");

    // Quota exceeded on write stays STORAGE_ERROR with QUOTA_EXCEEDED cause
    const fixtures = makeFixtures();
    const quotaRaw = createMemoryStorage({}, { quotaExceeded: true });
    const quotaRepo = createRepository(createStorageService(() => quotaRaw));
    const quotaCreate = await quotaRepo.create("tasks", stripSystemFields(fixtures.tasks));
    assert(!quotaCreate.ok);
    assertEqual(quotaCreate.error.code, "STORAGE_ERROR");
    assertEqual(quotaCreate.cause.code, "QUOTA_EXCEEDED");

    // Unavailable storage stays STORAGE_ERROR with STORAGE_UNAVAILABLE cause
    const unavailRepo = createRepository(createStorageService(() => null));
    const unavailCreate = await unavailRepo.create("tasks", stripSystemFields(fixtures.tasks));
    assert(!unavailCreate.ok);
    assertEqual(unavailCreate.error.code, "STORAGE_ERROR");
    assertEqual(unavailCreate.cause.code, "STORAGE_UNAVAILABLE");

    // Legacy record missing new schema fields remains readable without mutation
    const legacyRaw = createMemoryStorage({
      "ppd:collection:tasks": JSON.stringify([{ id: "legacy-1", title: "Old task" }]),
    });
    const legacyRepo = createRepository(createStorageService(() => legacyRaw));
    const legacyRead = await legacyRepo.getAll("tasks");
    assert(legacyRead.ok && legacyRead.records.length === 1 && legacyRead.records[0].id === "legacy-1");
    assertEqual(legacyRaw.setCalls, 0, "reading legacy data must not rewrite storage");
  });

  await test("validateCollection reports per-item results and rejects non-array input", async () => {
    const fixtures = makeFixtures();
    const nonArray = validator.validateCollection("tasks", { items: [] });
    assert(!nonArray.ok && nonArray.errors[0].code === VALIDATION_ERROR_CODES.INVALID_TYPE);

    const mixed = validator.validateCollection("tasks", [
      fixtures.tasks,
      { ...fixtures.tasks, id: "task-2", title: "" },
      { ...fixtures.tasks },
    ]);
    assert(!mixed.ok);
    assertEqual(mixed.items.length, 3);
    assert(mixed.items[0].ok === true);
    assert(mixed.items[1].ok === false && mixed.items[1].errors[0].path === "title");
    assert(mixed.items[2].ok === false && mixed.items[2].errors[0].code === VALIDATION_ERROR_CODES.DUPLICATE_ID);
  });

  await test("validateReferences direct API ignores null foreign keys and validates non-null links", async () => {
    const fixtures = makeFixtures();
    const noRefNeeded = validator.validateReferences("tasks", fixtures.tasks, null);
    assert(noRefNeeded.ok, "all-null foreign keys pass without snapshots");

    const directMissing = validator.validateReferences(
      "finance",
      { ...fixtures.finance, projectId: "missing" },
      { projects: [fixtures.projects] },
    );
    assert(!directMissing.ok && directMissing.errors[0].code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND);

    const directValid = validator.validateReferences(
      "finance",
      { ...fixtures.finance, projectId: "proj-1" },
      { projects: [fixtures.projects] },
    );
    assert(directValid.ok);
  });

  await test("Validates numeric foreign keys and resolves references with strict equality", async () => {
    const fixtures = makeFixtures();
    const numericProject = { ...fixtures.projects, id: 1 };
    const taskWithNumericReference = { ...fixtures.tasks, projectId: 1 };
    const directNumeric = validator.validateReferences(
      "tasks",
      taskWithNumericReference,
      { projects: [numericProject] },
    );
    assert(directNumeric.ok, "numeric foreign key should resolve to numeric record ID");

    const typeMismatch = validator.validateReferences(
      "tasks",
      { ...taskWithNumericReference, projectId: "1" },
      { projects: [numericProject] },
    );
    assert(!typeMismatch.ok);
    assertEqual(typeMismatch.errors[0].code, VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND);

    const invalidForeignKey = validator.validateReferences(
      "tasks",
      { ...taskWithNumericReference, projectId: Infinity },
      { projects: [numericProject] },
    );
    assert(!invalidForeignKey.ok, "non-finite foreign keys must fail reference validation");
    assertEqual(invalidForeignKey.errors[0].code, VALIDATION_ERROR_CODES.INVALID_REFERENCE);

    const schemaValidated = validator.validateRecord(
      "finance",
      { ...fixtures.finance, projectId: 1 },
      { mode: "stored" },
    );
    assert(schemaValidated.ok, "numeric foreign keys should pass field validation");
  });

  await test("Distinguishes null, missing property, and explicit undefined on optional fields", async () => {
    const fixtures = makeFixtures();
    const baseGoal = stripSystemFields(fixtures.goals);

    const withNull = validator.validateRecord("goals", { ...baseGoal, unit: null }, { mode: "create" });
    assert(withNull.ok);

    const withUndef = validator.validateRecord("goals", { ...baseGoal, unit: undefined }, { mode: "create" });
    assert(!withUndef.ok && withUndef.errors[0].path === "unit" && withUndef.errors[0].code === VALIDATION_ERROR_CODES.REQUIRED);

    const { unit: _omitted, ...withoutUnit } = baseGoal;
    void _omitted;
    const withMissing = validator.validateRecord("goals", withoutUnit, { mode: "stored" });
    assert(!withMissing.ok && withMissing.errors.some((e) => e.path === "unit" && e.code === VALIDATION_ERROR_CODES.REQUIRED));
  });

  await test("Repository with checkReferences validates cross-collection links", async () => {
    const fixtures = makeFixtures();
    const rawStorage = createMemoryStorage({
      "ppd:collection:projects": JSON.stringify([fixtures.projects]),
    });
    const repo = createRepository(createStorageService(() => rawStorage), {
      checkReferences: true,
    });

    const missingProj = await repo.create("tasks", {
      ...stripSystemFields(fixtures.tasks),
      projectId: "non-existent-project",
    });
    assert(!missingProj.ok);
    assertEqual(missingProj.error.code, "VALIDATION_FAILED");
    assertEqual(missingProj.error.details.errors[0].code, VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND);
    assertEqual(rawStorage.setCalls, 0);

    const validProj = await repo.create("tasks", {
      ...stripSystemFields(fixtures.tasks),
      projectId: fixtures.projects.id,
    });
    assert(validProj.ok, "existing project reference should succeed");

    const numericProjectRaw = createMemoryStorage({
      "ppd:collection:projects": JSON.stringify([{ ...fixtures.projects, id: 1 }]),
    });
    const numericProjectRepo = createRepository(
      createStorageService(() => numericProjectRaw),
      { checkReferences: true },
    );
    const numericRef = await numericProjectRepo.create("tasks", {
      ...stripSystemFields(fixtures.tasks),
      projectId: 1,
    });
    assert(numericRef.ok, "Repository should accept and resolve a numeric foreign key");
  });

  await test("Repository updates numeric-ID records without coercion and rejects immutable ID changes", async () => {
    const fixtures = makeFixtures();
    const numericTask = { ...fixtures.tasks, id: 1 };
    const rawStorage = createMemoryStorage({
      "ppd:collection:tasks": JSON.stringify([numericTask]),
    });
    const repo = createRepository(createStorageService(() => rawStorage));

    const updated = await repo.update("tasks", 1, { status: "done" });
    assert(updated.ok, `numeric-ID update should succeed: ${JSON.stringify(updated.error)}`);
    assertEqual(updated.record.id, 1, "numeric ID must remain numeric");
    assertEqual(rawStorage.setCalls, 1);
    assert((await repo.getById("tasks", 1)).found);
    assert(!(await repo.getById("tasks", "1")).found, "string \"1\" must not match numeric 1");

    rawStorage.resetSetCalls();
    const immutableFailure = await repo.update("tasks", 1, { id: "1", title: "Changed" });
    assert(!immutableFailure.ok);
    assert(immutableFailure.error.details.errors.some(
      (e) => e.path === "id" && e.code === VALIDATION_ERROR_CODES.IMMUTABLE_FIELD,
    ));
    assertEqual(rawStorage.setCalls, 0, "failed immutable-ID update must not write storage");
  });

  await test("Repository creates numeric IDs, distinguishes mixed ID types, and blocks numeric duplicates", async () => {
    const fixtures = makeFixtures();
    const rawStorage = createMemoryStorage();
    const repo = createRepository(createStorageService(() => rawStorage));
    const numeric = await repo.create("tasks", { ...stripSystemFields(fixtures.tasks), id: 1 });
    assert(numeric.ok, `numeric ID create should succeed: ${JSON.stringify(numeric.error)}`);
    assertEqual(numeric.record.id, 1);

    const sameDigitsString = await repo.create("tasks", {
      ...stripSystemFields(fixtures.tasks),
      id: "1",
    });
    assert(sameDigitsString.ok, "number 1 and string \"1\" should be distinct in Repository");

    rawStorage.resetSetCalls();
    const duplicate = await repo.create("tasks", { ...stripSystemFields(fixtures.tasks), id: 1 });
    assert(!duplicate.ok);
    assertEqual(duplicate.error.code, "DUPLICATE_ID");
    assertEqual(rawStorage.setCalls, 0, "duplicate numeric ID must not write storage");
  });

  await test("createValidator accepts optional idFactory/clock configuration without error", async () => {
    const custom = createValidator({
      idFactory: () => "custom-id",
      clock: () => "2026-12-02T00:00:00.000Z",
    });
    const fixtures = makeFixtures();
    const res = custom.validateRecord("projects", stripSystemFields(fixtures.projects), {
      mode: "create",
    });
    assert(res.ok && !("id" in res.value));
  });

  await test("Repository validates references by default on create/update and ignores finance category existence", async () => {
    const f = makeFixtures();
    const raw = createMemoryStorage({
      "ppd:collection:projects": JSON.stringify([f.projects]),
      "ppd:collection:goals": JSON.stringify([f.goals]),
    });
    const repo = createRepository(createStorageService(() => raw));
    const valid = await repo.create("tasks", { ...stripSystemFields(f.tasks), projectId: f.projects.id, goalId: f.goals.id });
    assert(valid.ok, "existing references should pass without opting in");
    raw.resetSetCalls();
    const missing = await repo.create("tasks", { ...stripSystemFields(f.tasks), id: "missing", projectId: "absent" });
    assert(!missing.ok && missing.error.details.errors.some((e) => e.code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND));
    assertEqual(raw.setCalls, 0);
    for (const [collection, data] of [
      ["tasks", { ...stripSystemFields(f.tasks), id: "missing-goal", goalId: "absent" }],
      ["tasks", { ...stripSystemFields(f.tasks), id: "missing-parent", parentTaskId: "absent" }],
      ["finance", { ...stripSystemFields(f.finance), projectId: "absent" }],
    ]) {
      const invalid = await repo.create(collection, data);
      assert(!invalid.ok && invalid.error.details.errors.some((e) => e.code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND), `${collection} missing reference should fail`);
    }
    const finance = await repo.create("finance", { ...stripSystemFields(f.finance), categoryId: "unmodeled-category" });
    assert(finance.ok, "categoryId must not require a categories collection");
    const note = await repo.create("notes", { ...stripSystemFields(f.notes), linkedEntityType: "projects", linkedEntityId: f.projects.id });
    assert(note.ok);
    const badNote = await repo.create("notes", { ...stripSystemFields(f.notes), id: "bad-note", linkedEntityType: "habits", linkedEntityId: "h1" });
    assert(!badNote.ok && badNote.error.details.errors.some((e) => e.path === "linkedEntityType" && e.code === VALIDATION_ERROR_CODES.INVALID_REFERENCE));
    const mismatched = await repo.create("notes", { ...stripSystemFields(f.notes), id: "half-note", linkedEntityType: "projects", linkedEntityId: null });
    assert(!mismatched.ok && mismatched.error.details.errors.some((e) => e.code === VALIDATION_ERROR_CODES.INVALID_REFERENCE));
    const absentNote = await repo.create("notes", { ...stripSystemFields(f.notes), id: "absent-note", linkedEntityType: "projects", linkedEntityId: "gone" });
    assert(!absentNote.ok && absentNote.error.details.errors.some((e) => e.code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND));
  });

  await test("Repository validates parent cycles on create/update and leaves storage unchanged on failure", async () => {
    const f = makeFixtures();
    const a = { ...f.tasks, id: "A", parentTaskId: "B" };
    const b = { ...f.tasks, id: "B", parentTaskId: null };
    const c = { ...f.tasks, id: "C", parentTaskId: null };
    const raw = createMemoryStorage({ "ppd:collection:tasks": JSON.stringify([a, b, c]) });
    const repo = createRepository(createStorageService(() => raw));
    const before = raw.snapshot();
    const two = await repo.update("tasks", "B", { parentTaskId: "A" });
    assert(!two.ok && two.error.details.errors.some((e) => e.meta?.reason === "TASK_CYCLE"));
    assertDeepEqual(raw.snapshot(), before);
    const three = await repo.update("tasks", "B", { parentTaskId: "C" });
    assert(three.ok, "acyclic hierarchy should remain valid");
    const self = await repo.create("tasks", { ...stripSystemFields(f.tasks), id: "self", parentTaskId: "self" });
    assert(!self.ok);
    const child = await repo.create("tasks", { ...stripSystemFields(f.tasks), id: "child", parentTaskId: "A" });
    assert(child.ok);
  });

  await test("Repository rejects two-task and three-task cycles on create and update without writes", async () => {
    const f = makeFixtures();
    const assertCycleRejected = async (raw, attempt, label) => {
      const repo = createRepository(createStorageService(() => raw));
      const before = raw.snapshot();
      raw.resetSetCalls();
      const result = await attempt(repo);
      assert(!result.ok, `${label} should be rejected`);
      assertEqual(result.error.code, "VALIDATION_FAILED", `${label} error code`);
      assert(result.error.details.errors.some(
        (issue) => issue.code === VALIDATION_ERROR_CODES.INVALID_REFERENCE &&
          issue.path === "parentTaskId" && issue.meta?.reason === "TASK_CYCLE",
      ), `${label} should report structured TASK_CYCLE validation error`);
      assertEqual(raw.setCalls, 0, `${label} must not write storage`);
      assertDeepEqual(raw.snapshot(), before, `${label} must preserve stored data`);
    };

    const a = { ...f.tasks, id: "A", parentTaskId: "B" };
    const b = { ...f.tasks, id: "B", parentTaskId: null };
    const twoCycle = createMemoryStorage({ "ppd:collection:tasks": JSON.stringify([a, b]) });
    await assertCycleRejected(twoCycle, async (repo) => await repo.update("tasks", "B", { parentTaskId: "A" }), "two-task A -> B -> A update");

    const c = { ...f.tasks, id: "C", parentTaskId: null };
    const threeCycle = createMemoryStorage({ "ppd:collection:tasks": JSON.stringify([
      { ...a, parentTaskId: "B" }, { ...b, parentTaskId: "C" }, c,
    ]) });
    await assertCycleRejected(threeCycle, async (repo) => await repo.update("tasks", "C", { parentTaskId: "A" }), "three-task A -> B -> C -> A update");

    const openTwoCycle = createMemoryStorage({
      "ppd:collection:tasks": JSON.stringify([{ ...a, parentTaskId: "B" }]),
    });
    await assertCycleRejected(openTwoCycle, async (repo) => await repo.create("tasks", {
      ...stripSystemFields(f.tasks), id: "B", parentTaskId: "A",
    }), "create closing two-task cycle");

    const openThreeCycle = createMemoryStorage({
      "ppd:collection:tasks": JSON.stringify([
        { ...a, parentTaskId: "B" }, { ...b, parentTaskId: "C" },
      ]),
    });
    await assertCycleRejected(openThreeCycle, async (repo) => await repo.create("tasks", {
      ...stripSystemFields(f.tasks), id: "C", parentTaskId: "A",
    }), "create closing three-task cycle");

    // A numeric ID and its same-looking string are different nodes.
    const mixed = createMemoryStorage({ "ppd:collection:tasks": JSON.stringify([
      { ...f.tasks, id: 1, parentTaskId: null },
      { ...f.tasks, id: "1", parentTaskId: null },
    ]) });
    const mixedRepo = createRepository(createStorageService(() => mixed));
    const mixedBefore = mixed.snapshot();
    const distinctTypes = await mixedRepo.update("tasks", 1, { parentTaskId: "1" });
    assert(distinctTypes.ok, "number 1 and string \"1\" must remain distinct in the parent chain");
    assertEqual(mixed.setCalls, 1);
    assert((await mixedRepo.getById("tasks", 1)).record.parentTaskId === "1");
    assert((await mixedRepo.getById("tasks", "1")).record.parentTaskId === null);
    assert(mixedBefore["ppd:collection:tasks"] !== mixed.snapshot()["ppd:collection:tasks"]);

    // Existing anomalous cycles terminate and are rejected rather than looping.
    const anomalous = createMemoryStorage({ "ppd:collection:tasks": JSON.stringify([
      { ...f.tasks, id: "X", parentTaskId: "Y" },
      { ...f.tasks, id: "Y", parentTaskId: "X" },
      { ...f.tasks, id: "Z", parentTaskId: null },
    ]) });
    await assertCycleRejected(anomalous, async (repo) => await repo.update("tasks", "Z", { parentTaskId: "X" }), "update into pre-existing anomalous cycle");
  });

  await test("Repository restricts deletes for every approved incoming reference", async () => {
    const f = makeFixtures();
    const task = { ...f.tasks, id: "task-x" };
    const goal = { ...f.goals, id: "goal-x" };
    const project = { ...f.projects, id: "project-x" };
    const dependentTask = { ...f.tasks, id: "child-x", projectId: project.id, goalId: goal.id, parentTaskId: task.id };
    const noteTask = { ...f.notes, id: "note-task", linkedEntityType: "tasks", linkedEntityId: task.id };
    const noteGoal = { ...f.notes, id: "note-goal", linkedEntityType: "goals", linkedEntityId: goal.id };
    const noteProject = { ...f.notes, id: "note-project", linkedEntityType: "projects", linkedEntityId: project.id };
    const finance = { ...f.finance, projectId: project.id };
    const raw = createMemoryStorage({
      "ppd:collection:tasks": JSON.stringify([task, dependentTask]),
      "ppd:collection:goals": JSON.stringify([goal]),
      "ppd:collection:projects": JSON.stringify([project]),
      "ppd:collection:notes": JSON.stringify([noteTask, noteGoal, noteProject]),
      "ppd:collection:finance": JSON.stringify([finance]),
      "ppd:collection:habits": JSON.stringify([f.habits]),
    });
    const repo = createRepository(createStorageService(() => raw));
    for (const [collection, id] of [["projects", project.id], ["goals", goal.id], ["tasks", task.id]]) {
      const before = raw.snapshot();
      const removed = await repo.delete(collection, id);
      assert(!removed.ok && removed.error.code === "REFERENCE_RESTRICTED", JSON.stringify(removed));
      assert(JSON.stringify(raw.snapshot()) === JSON.stringify(before), "delete restriction must not modify storage");
    }
    const free = await repo.delete("habits", f.habits.id);
    assert(free.ok && free.deleted === true, JSON.stringify(free));
  });

  await test("Reference snapshot read errors preserve storage causes and never write", async () => {
    const f = makeFixtures();
    const raw = createMemoryStorage({ "ppd:collection:tasks": "[]" }, { throwOnGetKey: "ppd:collection:projects" });
    const repo = createRepository(createStorageService(() => raw));
    const failed = await repo.create("tasks", { ...stripSystemFields(f.tasks), projectId: "p" });
    assert(!failed.ok && failed.error.code === "STORAGE_ERROR");
    assertEqual(failed.cause.code, "STORAGE_READ_FAILED");
    assertEqual(raw.setCalls, 0);
    let providerCalls = 0;
    const unavailable = createRepository(createStorageService(() => (++providerCalls === 1 ? createMemoryStorage({ "ppd:collection:finance": "[]" }) : null)));
    const unavailableResult = await unavailable.create("finance", { ...stripSystemFields(f.finance), projectId: "p" });
    assert(!unavailableResult.ok && unavailableResult.cause.code === "STORAGE_UNAVAILABLE");
  });

  await test("Delete RESTRICT checks each specified relationship independently", async () => {
    const f = makeFixtures();
    const cases = [
      ["projects", "p", "tasks", { ...f.tasks, projectId: "p" }, "projectId"],
      ["projects", "p", "finance", { ...f.finance, projectId: "p" }, "projectId"],
      ["projects", "p", "notes", { ...f.notes, linkedEntityType: "projects", linkedEntityId: "p" }, "linkedEntityId"],
      ["goals", "g", "tasks", { ...f.tasks, goalId: "g" }, "goalId"],
      ["goals", "g", "notes", { ...f.notes, linkedEntityType: "goals", linkedEntityId: "g" }, "linkedEntityId"],
      ["tasks", "t", "tasks", { ...f.tasks, id: "child", parentTaskId: "t" }, "parentTaskId"],
      ["tasks", "t", "notes", { ...f.notes, linkedEntityType: "tasks", linkedEntityId: "t" }, "linkedEntityId"],
    ];
    for (const [target, id, source, reference, field] of cases) {
      const targetRecord = target === "projects" ? { ...f.projects, id } : target === "goals" ? { ...f.goals, id } : { ...f.tasks, id };
      const seeded = { [`ppd:collection:${target}`]: JSON.stringify([targetRecord]) };
      seeded[`ppd:collection:${source}`] = JSON.stringify(source === target ? [targetRecord, reference] : [reference]);
      const raw = createMemoryStorage(seeded);
      const result = await createRepository(createStorageService(() => raw)).delete(target, id);
      assert(!result.ok && result.error.code === "REFERENCE_RESTRICTED", `${target} reference should block deletion`);
      assert(result.error.details.references.some((item) => item.collection === source && item.field === field));
      assertEqual(raw.setCalls, 0);
    }
  });

  await test("Delete RESTRICT allows unreferenced Projects, Goals, and Tasks", async () => {
    const f = makeFixtures();
    for (const [collection, record] of [
      ["projects", { ...f.projects, id: "free-project" }],
      ["goals", { ...f.goals, id: "free-goal" }],
      ["tasks", { ...f.tasks, id: "free-task", parentTaskId: null }],
    ]) {
      const raw = createMemoryStorage({
        [`ppd:collection:${collection}`]: JSON.stringify([record]),
        "ppd:collection:tasks": collection === "tasks" ? JSON.stringify([record]) : "[]",
        "ppd:collection:finance": "[]",
        "ppd:collection:notes": "[]",
      });
      const repo = createRepository(createStorageService(() => raw));
      const result = await repo.delete(collection, record.id);
      assert(result.ok && result.deleted === true && result.found === true,
        `${collection} without references should delete successfully: ${JSON.stringify(result)}`);
      assertEqual(raw.setCalls, 1, `${collection} deletion should write once`);
      assertDeepEqual(JSON.parse(raw.snapshot()[`ppd:collection:${collection}`]), [],
        `${collection} should be removed from its collection`);
    }
  });

  await test("Delete fails on dependent collection read errors without writes or data changes", async () => {
    const f = makeFixtures();
    const cases = [
      ["projects", { ...f.projects, id: "project-read-error" }, "tasks"],
      ["goals", { ...f.goals, id: "goal-read-error" }, "tasks"],
      ["tasks", { ...f.tasks, id: "task-read-error", parentTaskId: null }, "notes"],
    ];
    for (const [collection, target, dependent] of cases) {
      const seeded = {
        [`ppd:collection:${collection}`]: JSON.stringify([target]),
        "ppd:collection:tasks": collection === "tasks" ? JSON.stringify([target]) : "[]",
        "ppd:collection:finance": "[]",
        "ppd:collection:notes": "[]",
      };
      const key = `ppd:collection:${dependent}`;
      const raw = createMemoryStorage(seeded, { throwOnGetKey: key });
      const repo = createRepository(createStorageService(() => raw));
      const before = raw.snapshot();
      const result = await repo.delete(collection, target.id);
      assert(!result.ok && result.deleted === false, `${collection} delete should fail on ${dependent} read error`);
      assertEqual(result.error.code, "STORAGE_ERROR");
      assertEqual(result.cause.code, "STORAGE_READ_FAILED", "original storage read cause should be preserved");
      assertEqual(raw.setCalls, 0, "failed delete must not write storage");
      assertDeepEqual(raw.snapshot(), before, "failed delete must leave stored data unchanged");
    }
  });

  await test("Repository update verifies valid and missing foreign keys and rejects reference-based deletion", async () => {
    const f = makeFixtures();
    const raw = createMemoryStorage({
      "ppd:collection:projects": JSON.stringify([f.projects]),
      "ppd:collection:tasks": JSON.stringify([{ ...f.tasks, id: "task-u" }]),
    });
    const repo = createRepository(createStorageService(() => raw));
    assert((await repo.update("tasks", "task-u", { projectId: f.projects.id })).ok);
    raw.resetSetCalls();
    const before = raw.snapshot();
    const bad = await repo.update("tasks", "task-u", { projectId: "gone" });
    assert(!bad.ok && bad.error.details.errors.some((e) => e.code === VALIDATION_ERROR_CODES.REFERENCE_NOT_FOUND));
    assertEqual(raw.setCalls, 0);
    assertDeepEqual(raw.snapshot(), before);
  });

  const passedCount = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed);
  return {
    total: results.length,
    passed: passedCount,
    failed: failed.length,
    results,
  };
}
