import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { openWorkspace, references } from "../dist/tools/workspace.js";
import { fileTools } from "../dist/tools/files.js";
import { runAgent } from "../dist/core/agent-loop.js";

const source = "before\r\nremove\r\nafter\r\n";
const read = { id: "a", name: "read_file", input: { path: "a.ts", start: 1, count: 3 } };
const edit = { id: "b", name: "replace_lines", input: { path: "a.ts", start: 2, before: "remove", after: "new" } };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "coding-agent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "a.ts");
  await writeFile(path, source);
  const workspace = await openWorkspace(root, ["a.ts"]);
  return { path, root, workspace };
}

async function exercise(workspace, review, readOnly = false) {
  const replies = [{ text: "", calls: [read] }, { text: "", calls: [edit] }, { text: "done", calls: [] }];
  return runAgent("Update @a.ts", { askModel: async () => replies.shift(), ...fileTools(workspace, review, readOnly) });
}

test("only explicit paths are attached, including quoted file names", () => {
  assert.deepEqual(references('Read @a.ts and @"some file.ts" @a.ts user@example.com'), ["a.ts", "some file.ts"]);
});

test("approved edits preserve CRLF and surrounding text", async t => {
  const { path, workspace } = await fixture(t);
  const result = await exercise(workspace, async patch => { assert.deepEqual(patch, edit.input); return true; });
  assert.equal(result.reason, "answered");
  assert.equal(await readFile(path, "utf8"), source.replace("remove", "new"));
});

test("rejection and plan mode leave the original file unchanged", async t => {
  const { path, workspace } = await fixture(t);
  let approvals = 0;
  for (const readOnly of [false, true]) {
    await exercise(workspace, async () => { approvals++; return false; }, readOnly);
  }
  assert.equal(approvals, 1);
  assert.equal(await readFile(path, "utf8"), source);
});

test("a concurrent change during review wins over the stale edit", async t => {
  const { path, workspace } = await fixture(t);
  const result = await exercise(workspace, async () => { await writeFile(path, "from editor"); return true; });
  assert.equal(result.reason, "error");
  assert.equal(await readFile(path, "utf8"), "from editor");
});

test("no unobserved edits or unlisted reads", async t => {
  const { workspace } = await fixture(t);
  const tools = fileTools(workspace, async () => true, false);
  assert.match(tools.validate(edit), /Read/);
  assert.match(tools.validate({ ...read, input: { ...read.input, path: "b.ts" } }), /attached/);
  await tools.runTool(read, new AbortController().signal);
  assert.match(tools.validate({ ...edit, input: { ...edit.input, before: "wrong" } }), /match/);
});

test("reject hidden files, path traversal, absolute paths and large files", async t => {
  const { root, path } = await fixture(t);
  await writeFile(join(root, ".env"), "fake");
  await writeFile(join(root, "large"), Buffer.alloc(270000));
  for (const bad of [".env", "../a.ts", path, "large"]) {
    await assert.rejects(openWorkspace(root, [bad]));
  }
});

test("reject a directory junction before looking up its contents", async t => {
  let alias = process.env.AGENT_TEST_JUNCTION;
  if (!alias) {
    const { root } = await fixture(t);
    alias = join(root, "alias");
    await mkdir(join(root, "dir"));
    try {
      await symlink(join(root, "dir"), alias, "junction");
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      return t.skip("Junction creation is restricted. Set AGENT_TEST_JUNCTION to an existing directory link.");
    }
  }
  await assert.rejects(openWorkspace(dirname(alias), [basename(alias) + "/a.ts"]), /Linked paths/);
});
