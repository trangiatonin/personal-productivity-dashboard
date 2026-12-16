import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const roots = ["js", "tests", "supabase/tests"].map((path) => resolve(repoRoot, path));
const files = [];

async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await collect(path);
    else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) files.push(path);
  }
}

for (const root of roots) await collect(root);
files.sort((a, b) => a.localeCompare(b));
let failures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { cwd: repoRoot, encoding: "utf8" });
  const label = file.slice(repoRoot.length + 1).replaceAll("\\", "/");
  console.log(`COMMAND: node --check ${label}`);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  console.log(`EXIT CODE: ${result.status ?? "signal"} (${label})`);
  if (result.status !== 0) failures += 1;
}
console.log(`${failures === 0 ? "PASS" : "FAIL"}: ${files.length - failures}/${files.length} JavaScript syntax checks passed.`);
process.exitCode = failures === 0 ? 0 : 1;
