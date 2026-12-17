export async function createAndRegisterAuthUser({ create, login, registry }) {
  const user = await create();
  const id = user?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Auth creation succeeded without returning a fixture user ID.");
  }

  // Register immediately: login can fail after Auth has already persisted the user.
  registry.push(id);
  const session = await login(user);
  if (typeof session?.access_token !== "string" || session.access_token.length === 0) {
    throw new Error("Auth login succeeded without returning an access token.");
  }
  return { id, token: session.access_token };
}

export async function cleanupRegisteredAuthUsers(userIds, deleteUser) {
  const deleted = [];
  const failures = [];
  for (const id of [...userIds].reverse()) {
    try {
      await deleteUser(id);
      deleted.push(id);
    } catch (error) {
      failures.push({ id, error });
    }
  }
  return { deleted, failures };
}
