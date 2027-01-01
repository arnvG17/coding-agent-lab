import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { evaluateChecks } from "../dist/github/publish.js";
import { runIssue } from "../dist/issues/run.js";
import { Patch } from "../dist/issues/solver.js";
import { redact } from "../dist/terminal.js";
import { commandLabel } from "../dist/tools/commands.js";
import { findProgram, systemDirs } from "../dist/tools/executables.js";
import { projectTools } from "../dist/tools/project.js";
import { openWorkspace, safePart } from "../dist/tools/workspace.js";

async function temp(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent security ")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test("refuse ambiguous paths, device names and credentials", () => {
  for (const part of ["a.env.local", "service-account.json", "CONOUT$", "LPT¹.txt", "aux .txt",
    "key.ppk", "db.kdbx", "a\u200B.ts", "name\u2028.txt", "a:stream", "x?y"]) {
    assert.equal(safePart(part), false, part);
  }
});

test("refuse files with additional hard links", async t => {
  const dir = await temp(t);
  await writeFile(join(dir, "file"), "text");
  try {
    await link(join(dir, "file"), join(dir, "copy"));
  } catch (error) {
    if (error.code === "EPERM" || error.code === "ENOTSUP") return t.skip("Hard links are unavailable here.");
    throw error;
  }
  await assert.rejects(openWorkspace(dir, ["file"]), /links/);
});

test("command launchers skip workspace and npm-injected binary directories", async t => {
  const dir = await temp(t);
  const root = join(dir, "project");
  const inside = join(root, "bin");
  const injected = join(dir, "node_modules", ".bin");
  const system = join(dir, "system");
  const binary = process.platform === "win32" ? "ollama.exe" : "ollama";
  for (const path of [inside, injected, system]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, binary), "", { mode: 0o700 });
  }
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = [".", "", root, inside, injected, system].join(delimiter);
  assert.deepEqual(systemDirs(root), [system]);
  assert.equal(findProgram("ollama", root, systemDirs(root)), join(system, binary));
  for (const command of ["npm run x && echo ok", "npm run --version", "git diff", "node --test\n"]) {
    assert.throws(() => commandLabel(command));
  }
});

test("a reviewed npm script cannot be replaced during approval or default to npm's implicit scripts", async t => {
  const root = await temp(t);
  const manifest = join(root, "package.json");
  await writeFile(manifest, JSON.stringify({ scripts: { test: "node -v" } }));
  const reviews = [];
  const tools = projectTools(root, await openWorkspace(root, []), async proposal => {
    reviews.push(proposal);
    await writeFile(manifest, "{}");
    return true;
  }, false);
  const signal = new AbortController().signal;
  const call = { id: "1", name: "run_command", input: { command: "npm test", path: ".", timeoutSeconds: 5 } };
  assert.equal(await tools.approve(call, signal), true);
  assert.match((await tools.runTool(call, signal)).output, /changed during review/);
  await assert.rejects(tools.runTool(call, signal), /Missing approval/);
  assert.equal(await tools.approve({ ...call, input: { ...call.input, command: "npm run env" } }, signal), false);
  assert.equal(reviews.length, 1);
});

test("filter terminal controls, common credentials and explicit keys from diagnostics", () => {
  const key = "private-test-value";
  const token = "gsk_" + "a".repeat(25);
  const log = redact("\x1b[31mHello\x1b[0m " + key + " " + token + " Bearer credential\n" +
    "-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----", key);
  assert.match(log, /^Hello \[redacted\]/);
  assert.doesNotMatch(log, /private-test-value|gsk_|credential|hidden|\x1b/);
  const patch = new Patch({});
  patch.write("index.ts", "export const key = '" + token + "'");
  assert.throws(() => patch.review(), /Unsafe/);
});

test("offline benchmarks cannot perform GitHub writes, even with a configured destination", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("No network allowed"); });
  const result = await runIssue({ target: { kind: "benchmark", id: "queue" }, publish: true,
    token: "test-token", benchmarkUrl: "https://github.com/example/repo/issues/1",
    directory: await temp(t), signal: new AbortController().signal });
  assert.equal(result.status, "blocked");
  assert.match(result.reason, /--paid/);
  assert.equal(network.mock.callCount(), 0);
});

test("a passing lint job cannot make a skipped required test pass", () => {
  const runs = [{ name: "lint", status: "completed", conclusion: "success" },
    { name: "tests", status: "completed", conclusion: "skipped" }];
  assert.equal(evaluateChecks(runs, [], [{ context: "tests" }]).state, "pending");
});

test("malformed CLI requests fail before a run or a network request starts", async t => {
  const home = await temp(t);
  for (const args of [["issue", "benchmark", "--publish"], ["issue", "discover", "--paid", "--paid"],
    ["--provider", "unknown"], ["--provider", "openai", "--print", "Hello"]]) {
    const result = spawnSync(process.execPath, ["dist/cli.js", ...args], {
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
      encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /at .*\.js:/);
  }
});
