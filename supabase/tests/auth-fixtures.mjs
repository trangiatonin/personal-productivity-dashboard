import { randomUUID } from "node:crypto";

export function createAuthFixtureRegistry(runMarker = `ppd-test-${randomUUID()}`) {
  if (typeof runMarker !== "string" || runMarker.length < 8) throw new Error("Auth fixture run marker must be a unique string of at least eight characters.");
  return { runMarker, users: [] };
}

export async function paginateAuthAdminUsers(fetchPage, { pageSize = 100, maxPages = 100 } = {}) {
  if (typeof fetchPage !== "function") throw new TypeError("Auth admin pagination requires a page fetch function.");
  if (!Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(maxPages) || maxPages < 1) {
    throw new RangeError("Auth admin pagination limits must be positive integers.");
  }
  const users = [];
  const seenIds = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await fetchPage(page, pageSize);
    const current = Array.isArray(result) ? result : result?.users;
    if (!Array.isArray(current) || current.length > pageSize) {
      throw new Error(`Auth admin inventory page ${page} was malformed.`);
    }
    for (const user of current) {
      if (typeof user?.id !== "string" || !user.id) throw new Error(`Auth admin inventory page ${page} contained a user without an ID.`);
      if (seenIds.has(user.id)) throw new Error(`Auth admin inventory repeated user ID '${user.id}' across pages.`);
      seenIds.add(user.id);
      users.push(user);
    }
    if (current.length < pageSize) return users;
  }
  throw new Error(`Auth admin inventory reached the ${maxPages}-page safety limit without a terminal page.`);
}

export async function inventoryThenClose({ inventory, close }) {
  let value;
  let inventoryError;
  let closeError;
  try {
    value = await inventory();
  } catch (error) {
    inventoryError = error;
  }
  try {
    await close();
  } catch (error) {
    closeError = error;
  }
  if (inventoryError && closeError) {
    throw new AggregateError([inventoryError, closeError], "Final fixture inventory and database connection cleanup both failed.");
  }
  if (inventoryError) throw inventoryError;
  if (closeError) throw closeError;
  return value;
}

export function registerAuthFixture(registry, user, metadata = {}) {
  const id = user?.id;
  if (typeof id !== "string" || id.length === 0) throw new Error("Cannot register an Auth fixture without its returned user ID.");
  const email = user?.email ?? metadata.email ?? null;
  if (registry && !Array.isArray(registry) && Array.isArray(registry.users)) {
    if (registry.runMarker && (typeof email !== "string" || !email.startsWith(`${registry.runMarker}-`))) {
      throw new Error("Refusing to register an Auth fixture whose email is outside this test run marker.");
    }
    if (!registry.users.some((item) => item.id === id)) {
      registry.users.push({ id, email, status: "registered", registeredAt: new Date().toISOString() });
    }
  } else if (Array.isArray(registry)) {
    if (!registry.includes(id)) registry.push(id);
  } else {
    throw new Error("Auth fixture registry must be a run registry or current-run ID array.");
  }
  return id;
}

export function markAuthFixtureDeleted(registry, userId) {
  if (!registry || Array.isArray(registry) || !Array.isArray(registry.users)) return false;
  const fixture = registry.users.find((item) => item.id === userId);
  if (!fixture) return false;
  fixture.status = "verified_deleted";
  fixture.deletedAt = new Date().toISOString();
  return true;
}

export async function createAndRegisterAuthUser({ create, login, registry, reconcile, email }) {
  let user;
  try {
    user = await create();
  } catch (createError) {
    if (typeof reconcile === "function") {
      try {
        const matches = await reconcile({ email, runMarker: registry?.runMarker });
        for (const match of matches ?? []) registerAuthFixture(registry, match, { email: match?.email ?? email });
      } catch (reconcileError) {
        throw new AggregateError([createError, reconcileError], "Auth creation response was ambiguous and current-run identity reconciliation failed.");
      }
    }
    throw createError;
  }

  // Auth can persist a user before login or response parsing fails. Register as soon as its ID is known.
  const id = registerAuthFixture(registry, user, { email });
  const session = await login(user);
  if (typeof session?.access_token !== "string" || session.access_token.length === 0) {
    throw new Error("Auth login completed without returning an access token.");
  }
  return { id, email: user.email ?? email ?? null, token: session.access_token };
}

function registeredIds(registry) {
  if (Array.isArray(registry)) return [...new Set(registry)];
  if (registry && Array.isArray(registry.users)) {
    return [...new Set(registry.users.filter((item) => item.status !== "verified_deleted").map((item) => item.id))];
  }
  return [];
}

export async function cleanupRegisteredAuthUsers(registry, deleteUser, verifyDeleted = null) {
  const deleted = [];
  const failures = [];
  const ids = registeredIds(registry);
  if (registry && !Array.isArray(registry) && Array.isArray(registry.users) && registry.runMarker) {
    for (const fixture of registry.users.filter((item) => item.status !== "verified_deleted")) {
      if (typeof fixture.email !== "string" || !fixture.email.startsWith(`${registry.runMarker}-`)) {
        failures.push({ id: fixture.id, error: new Error("Refusing cleanup of an Auth identity outside the exact current-run email marker.") });
      }
    }
  }
  for (const id of ids.reverse()) {
    if (failures.some((item) => item.id === id)) continue;
    try {
      await deleteUser(id);
      if (typeof verifyDeleted === "function" && await verifyDeleted(id) !== true) {
        throw new Error("Auth user or collection rows remained after cleanup request.");
      }
      deleted.push(id);
      markAuthFixtureDeleted(registry, id);
    } catch (error) {
      failures.push({ id, error });
    }
  }
  return { deleted, failures, remaining: registeredIds(registry) };
}
