import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../dist/core/agent-loop.js";
import { openWorkspace } from "../dist/tools/workspace.js";
import { projectTools } from "../dist/tools/project.js";

const mkdir = { name: "create_directory", input: { path: "calc" } };
const write = (path, content) => ({ name: "write_file", input: { path, content } });
const run = { name: "run_command", input: { path: "calc", command: "npm test", timeoutSeconds: 30 } };
const list = { name: "list_directory", input: { path: "." } };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "project-check-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function exercise(steps, allow = true, readOnly = false) {
    const reviews = [], results = [];
    const workspace = await openWorkspace(root, []);
    const tools = projectTools(root, workspace, async item => {
      reviews.push(item);
      return allow;
    }, readOnly);
    const calls = steps.map((call, i) => ({ ...call, id: String(i) }));
    const outcome = await runAgent("Work on this repository", {
      ...tools,
      askModel: async history => history.length === 1 ? { calls, text: "" } : { calls: [], text: "done" },
      onResult: item => results.push(item),
    });
    assert.equal(outcome.reason, "answered", JSON.stringify(results));
    return { results, reviews };
  }
  return { root, exercise };
}

test("created files can be read in the same task and never overwritten by write_file", async t => {
  const { root, exercise } = await fixture(t);
  const path = "calc/src/main.jsx";
  const { results } = await exercise([mkdir, { name: "create_directory", input: { path: "calc/src" } },
    write(path, "first"), write(path, "second"), { name: "read_file", input: { path, start: 1, count: 1 } }]);
  assert.deepEqual(results.map(r => r.failed), [false, false, false, true, false]);
  assert.match(results.at(-1).output, /first/);
  assert.equal(await readFile(join(root, path), "utf8"), "first");
  assert.equal((await exercise([write("calc/next.js", "x")])).reviews.length, 1);
});

test("plan mode, refusal and invalid paths prevent side effects", async t => {
  const { exercise } = await fixture(t);
  const steps = [mkdir, write("calc/file", "text"), run, list];
  assert.equal((await exercise(steps, true, true)).reviews.length, 0);
  const declined = await exercise(steps, false);
  assert.equal(declined.reviews.length, 1);
  assert.ok(declined.results.every(r => r.failed));
  const paths = ["..", "dir/../outside", ".git", "C:/Users", "CON", "/etc", "a:stream", "file."];
  const blocked = await exercise(paths.map(path => ({ ...mkdir, input: { path } })));
  assert.equal(blocked.reviews.length, 0);
});

test("directory listings require permission and hide common secret names", async t => {
  const { root, exercise } = await fixture(t);
  for (const file of [".env", "secret.txt", "key.pem", "notes.txt"]) await writeFile(join(root,file), "private contents");
  const { reviews, results } = await exercise([list]);
  assert.equal(reviews.length, 1);
  assert.equal(results[0].output, ".\nnotes.txt");
});

test("only approved npm tasks run and nonzero exits reach the model", async t => {
  const { exercise } = await fixture(t);
  const pkg = JSON.stringify({ scripts: { test: "node -e \"process.exit(7)\"" } });
  const invalid = { ...run, input: { ...run.input, command: "npm test && echo bad" } };
  const { results, reviews } = await exercise([mkdir, write("calc/package.json", pkg), invalid, run]);
  assert.equal(reviews.length, 3);
  assert.match(reviews.at(-1).details, /npm test[\s\S]+30s/);
  assert.ok(results[2].failed && results[3].failed);
  assert.match(results[3].output, /^Exit 7/);
});

test("existing sources need permission each task and edits need a separate review", async t => {
  const { root, exercise } = await fixture(t);
  const path = "server.py";
  await writeFile(join(root, path), "port = 3000\n");
  const read = { name: "read_file", input: { path, start: 1, count: 2 } };
  const edit = { name: "replace_lines", input: { path, start: 1, before: "port = 3000", after: "port = 4000" } };
  const { reviews, results } = await exercise([read, read, edit, write("notes.md", "local")]);
  assert.ok(results.every(item => !item.failed));
  assert.deepEqual(reviews.map(item => item.kind ?? "edit"), ["read_file", "edit", "write_file"]);
  assert.equal(await readFile(join(root, path), "utf8"), "port = 4000\n");
  const refused = await exercise([read], false);
  assert.equal(refused.reviews.length, 1);
  assert.doesNotMatch(refused.results[0].output, /4000/);
  assert.equal((await exercise([read], true, true)).reviews.length, 0);
  assert.equal((await exercise([{ ...read, input: { ...read.input, path: ".env" } }])).reviews.length, 0);
});

test("project scripts work from an existing root and show the actual script before running", async t => {
  const { root, exercise } = await fixture(t);
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { lint: "node --version" } }));
  const check = { ...run, input: { ...run.input, path: ".", command: "npm run lint" } };
  const { reviews, results } = await exercise([check]);
  assert.match(reviews[0].details, /npm run lint[\s\S]*node --version/);
  assert.match(results[0].output, /^Exit 0/);
  assert.ok((await exercise([check], false)).results[0].failed);
});
