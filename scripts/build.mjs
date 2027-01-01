import { execFileSync } from "node:child_process";
import { chmod, lstat, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../dist/", import.meta.url);
const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");

// A renamed or removed module must never survive in a release.
const previous = await lstat(new URL("../dist", import.meta.url)).catch(error => {
  if (error.code !== "ENOENT") throw error;
});
if (previous) {
  if (!previous.isDirectory() || previous.isSymbolicLink()) throw new Error("Expected a local dist directory.");
  await rm(output, { recursive: true, maxRetries: 3 });
}
execFileSync(process.execPath, [compiler, "-p", "tsconfig.json"], { cwd: root, stdio: "inherit" });
await chmod(new URL("cli.js", output), 0o755);
