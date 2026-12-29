import { randomUUID } from "node:crypto";

export function createAuthFixtureRegistry(runMarker = `ppd-test-${randomUUID()}`) {
  if (typeof runMarker !== "string" || runMarker.length < 8) throw new Error("Auth fixture run marker must be a unique string of at least eight characters.");
  return { runMarker, users: [] };
}

export function registerAuthFixture(registry, user, metadata = {}) {
  const id = user?.id;
  if (typeof id !== "string" || id.length === 0) throw new Error("Cannot register an Auth fixture without its returned user ID.");
  const email = user?.email ?? metadata.email ?? null;
  if (registry && !Array.isArray(registry) && Array.isArray(registry.users)) {
    if (registry.runMarker && email && !email.includes(registry.runMarker)) {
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
  for (const id of registeredIds(registry).reverse()) {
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
