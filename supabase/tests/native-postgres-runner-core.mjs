export async function withScratchDatabases({ names, exists, create, run, drop }) {
  const owned = [];
  let result;
  let primaryError;
  try {
    for (const name of names) {
      if (await exists(name)) throw new Error(`Refusing to reuse pre-existing database '${name}'.`);
      await create(name);
      owned.push(name);
    }
    result = await run(names);
  } catch (error) {
    primaryError = error;
  }

  const cleanupErrors = [];
  for (const name of owned.reverse()) {
    try {
      await drop(name);
    } catch (error) {
      cleanupErrors.push(new Error(`Could not clean up scratch database '${name}': ${error.message}`, { cause: error }));
    }
  }
  if (primaryError && cleanupErrors.length) {
    throw new AggregateError([primaryError, ...cleanupErrors], "Database test failed and scratch cleanup was incomplete.");
  }
  if (primaryError) throw primaryError;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Scratch database cleanup failed.");
  return result;
}
