import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const supabasePackage = JSON.parse(await readFile(resolve(repoRoot, "node_modules/supabase/package.json"), "utf8"));
const supabaseBin = typeof supabasePackage.bin === "string" ? supabasePackage.bin : supabasePackage.bin?.supabase;
assert.ok(supabaseBin, "Installed Supabase package must expose its CLI entry point");
const cli = resolve(repoRoot, "node_modules/supabase", supabaseBin);
const placeholders = {
  OPENAI_API_KEY: "test-placeholder-not-a-secret",
  SUPABASE_AUTH_SMS_TWILIO_AUTH_TOKEN: "test-placeholder-not-a-secret",
  SUPABASE_AUTH_EXTERNAL_APPLE_SECRET: "test-placeholder-not-a-secret",
  SENDGRID_API_KEY: "test-placeholder-not-a-secret",
  S3_HOST: "127.0.0.1",
  S3_REGION: "local-test",
  S3_ACCESS_KEY: "test-access-key-not-a-secret",
  S3_SECRET_KEY: "test-placeholder-not-a-secret",
  SECRET_VALUE: "test-placeholder-not-a-secret",
};
const env = { ...process.env, ...placeholders };

const version = spawnSync(process.execPath, [cli, "--version"], { cwd: repoRoot, env, encoding: "utf8" });
if (version.error) throw version.error;
process.stdout.write(version.stdout ?? "");
process.stderr.write(version.stderr ?? "");
assert.equal(version.status, 0, "Supabase CLI version command must succeed");
assert.match(version.stdout ?? "", /\b3\.5\.0\b/, "Supabase CLI 3.5.0 is required for validation");

console.log("COMMAND: supabase config validate --resolve-env --workdir <repository> (test placeholders supplied in child environment)");
const validation = spawnSync(process.execPath, [cli, "config", "validate", "--resolve-env", "--workdir", repoRoot], {
  cwd: repoRoot,
  env,
  encoding: "utf8",
});
if (validation.error) throw validation.error;
process.stdout.write(validation.stdout ?? "");
process.stderr.write(validation.stderr ?? "");
console.log(`EXIT CODE: ${validation.status ?? "signal"} (Supabase config validation)`);
process.exitCode = validation.status ?? 1;
