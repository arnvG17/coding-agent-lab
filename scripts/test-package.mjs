import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const manifest = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("npm-shrinkwrap.json", "utf8"));
const npm = process.env.npm_execpath;
assert.ok(npm, "Run with npm run test:package");
for (const [name, pkg] of Object.entries(lock.packages)) {
  if (!name) continue;
  assert.match(pkg.resolved, /^https:\/\/registry\.npmjs\.org\//, name);
  assert.match(pkg.integrity, /^sha512-/, name);
  assert.ok(!pkg.hasInstallScript, "Review new install hook in " + name);
}
for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
  assert.ok(!manifest.scripts[hook], "Unexpected consumer hook " + hook);
}

const windows = process.platform === "win32";
const root = await mkdtemp(join(tmpdir(), "coding agent package "));
const prefix = join(root, "global");
const project = join(root, "sample project");
const run = (command, args, options = {}) => execFileSync(command, args, {
  windowsHide: true, timeout: 120000, encoding: "utf8", ...options,
});
try {
  await mkdir(project);
  await mkdir(prefix);
  // The outer publish dry run propagates npm_config_dry_run. The two local
  // operations below still need real files, confined to this temporary prefix.
  const report = run(process.execPath, [npm, "pack", "--dry-run=false", "--silent", "--json", "--pack-destination", root]);
  const [pack] = JSON.parse(report.slice(report.lastIndexOf("\n[") + 1));
  const source = await readdir("src", { recursive: true });
  const modules = source.filter(name => /\.tsx?$/.test(name) && !name.endsWith(".d.ts"))
    .map(name => "dist/" + name.split(sep).join("/").replace(/\.tsx?$/, ".js"));
  const expected = ["LICENSE", "README.md", "SECURITY.md", "CHANGELOG.md", "package.json", "npm-shrinkwrap.json", ...modules];
  assert.deepEqual(pack.files.map(file => file.path).sort(), expected.sort(), "Unexpected or missing package files");
  assert.equal(pack.name, manifest.name);
  assert.equal(pack.version, manifest.version);
  console.log("Verified " + pack.filename + " (" + pack.entryCount + " files, " + pack.size + " bytes)");

  // Use the tarball, npm's real global shims and an unrelated working directory.
  run(process.execPath, [npm, "install", "--global", "--prefix", prefix, "--dry-run=false", "--ignore-scripts",
    "--no-fund", "--no-audit", "--prefer-offline", "--fetch-retries=1", join(root, pack.filename)], { cwd: project });
  const bin = windows ? prefix : join(prefix, "bin");
  const installed = join(prefix, windows ? "" : "lib", "node_modules", manifest.name);
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (pkg.dev || pkg.devOptional) continue;
    const actual = JSON.parse(await readFile(join(installed, name, "package.json"), "utf8"));
    assert.equal(actual.version, pkg.version, "Unexpected installed version for " + name);
  }
  const env = {
    PATH: [bin, dirname(process.execPath), ...(windows ? [] : ["/bin", "/usr/bin"])].join(delimiter),
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root, NO_COLOR: "1",
    SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec,
  };
  const options = { cwd: project, env, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] };
  // Only fixed test arguments go through cmd.exe on Windows.
  const cli = (...args) => windows
    ? run(process.env.ComSpec, ["/d", "/c", "coding-agent.cmd", ...args], options)
    : run(join(bin, "coding-agent"), args, options);
  assert.equal(cli("--version").trim(), manifest.version);
  assert.match(cli("--help"), /--provider/);
  assert.match(cli("--provider", "replay", "--print", "demo"), /milliseconds/);
  for (const module of ["tui/app", "providers/sdk"]) {
    const url = pathToFileURL(join(installed, "dist", module + ".js")).href;
    run(process.execPath, ["--input-type=module", "-e", "await import(" + JSON.stringify(url) + ")"], options);
  }
  assert.match(cli("issue", "benchmark"), /replayed/);
  assert.match(cli("issue", "stats"), /1 reports/);
  assert.deepEqual(await readdir(project), [], "Offline commands changed the user's project");
  console.log("Installed CLI, UI, providers, offline replay and issue benchmark passed on " + process.platform + " " + process.version);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
