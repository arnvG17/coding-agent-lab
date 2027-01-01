import { createHash } from "node:crypto";
import { z } from "zod";
import { BudgetError, limits } from "../budget/ledger.js";
import { runAgent, type ToolCall } from "../core/agent-loop.js";
import { Skip, type Issue } from "../github/issues.js";
import type { Model, ToolSpec } from "../providers/issue-model.js";
import { plain, redact } from "../terminal.js";
import { editSchema, fileTools, readSchema } from "../tools/files.js";
import type { Source } from "../tools/issue-worker.js";
import { safePart } from "../tools/workspace.js";

const search = z.strictObject({ query: z.string().min(1).max(100) });
const create = z.strictObject({ path: z.string().max(240), content: z.string().min(1).max(12000) });
const reads: Record<string, ToolSpec> = {
  search: { schema: search, description: "Search project paths and source for a literal string." },
  read_file: { schema: readSchema, description: "Read a file from a 1-based start, count up to 80 lines." },
};
const edits: Record<string, ToolSpec> = {
  ...reads,
  replace_lines: { schema: editSchema, description: "Replace exact, recently read whole lines including indentation. Use the first line number as start." },
  create_file: { schema: create, description: "Create one new source, test or documentation file." },
  check: { schema: z.strictObject({}), description: "Run isolated project checks for the current patch." },
};
const decision = z.object({ take: z.boolean(), kind: z.enum(["bug", "feature", "tests", "docs", "refactor"]),
  reason: z.string().min(5).max(500),
  verify: z.string().max(500), files: z.array(z.string()).max(8) });
const allowed = /\.(?:[cm]?[jt]sx?|css|scss|mdx?|html|vue|svelte|txt)$/i;
const testFile = /(?:\btests?\/|__tests__\/|(?:^|[.\/-])(?:test|spec)\.)/i;

function editable(path: string) {
  return allowed.test(path) && path.split("/").every(safePart) &&
    !/[\r\n]|(?:^|\/)(?:dist|build|vendor|generated|coverage)\/|\.config\.|^acceptance\.mjs$/i.test(path);
}

export class Patch {
  readonly files = new Map<string, string>();
  readonly original = new Map<string, string>();
  kind?: z.infer<typeof decision>["kind"];
  constructor(readonly source: Source) {}

  async read(path: string) {
    if (this.files.has(path)) return this.files.get(path)!;
    if (!this.original.has(path)) this.original.set(path, await this.source.read(path));
    return this.original.get(path)!;
  }

  write(path: string, content: string) {
    if (!editable(path) || Buffer.byteLength(content) > 256 * 1024 || content.includes("\0")) throw new Error("Unsupported edit.");
    if (this.original.get(path) === content) this.files.delete(path);
    else this.files.set(path, content);
    if (this.files.size > 10) throw new Error("Change exceeds ten files.");
  }

  digest() {
    return createHash("sha256").update(JSON.stringify([...this.files].sort())).digest("hex");
  }

  review() {
    if (!this.files.size || this.files.size > 10) throw new Skip("No bounded patch to verify.");
    for (const [path, content] of this.files) {
      const original = this.original.get(path) ?? "";
      const old = new Set(original.split("\n"));
      const added = content.split("\n").filter(line => !old.has(line)).join("\n");
      if (!editable(path) || !content.trim() || redact(added) !== plain(added) ||
          /(?:PRIVATE KEY-----|\.(skip|only|todo)\s*\(|@ts-(ignore|nocheck)|eslint-disable)/.test(added)) {
        throw new Skip("Unsafe or unsupported change in " + path);
      }
      if (testFile.test(path) && original) {
        const assertions = (s: string) => s.match(/\b(?:test|it|expect|assert)\b/g)?.length ?? 0;
        if (assertions(content) < assertions(original)) throw new Skip("Existing test coverage was removed.");
      }
    }
  }

  async verifyBehavior() {
    const tests = new Map([...this.files].filter(([path]) => testFile.test(path)));
    if (this.kind === "docs" && [...this.files.keys()].some(path => !/\.(mdx?|txt)$/i.test(path))) {
      throw new Skip("Documentation change includes executable code.");
    }
    if (this.kind === "tests" && tests.size !== this.files.size) throw new Skip("Test-only change includes implementation edits.");
    if (this.kind !== "bug" && this.kind !== "feature") return;
    if (!tests.size || tests.size === this.files.size) throw new Skip("Expected both a regression test and a code change.");
    const before = await this.source.check(tests);
    if (before.ok) throw new Skip("The proposed regression test already passes on the unmodified code.");
  }

  // Retain a portable, full-file unified patch even after the workspace is destroyed.
  diff() {
    const lines = (s: string) => s ? s.replace(/\n$/, "").split("\n") : [];
    const block = (s: string, prefix: string) => lines(s).map(line => prefix + line + "\n").join("") +
      (s && !s.endsWith("\n") ? "\\ No newline at end of file\n" : "");
    return [...this.files].map(([path, content]) => {
      const before = this.original.get(path) ?? "";
      const from = this.original.has(path) ? "a/" + path : "/dev/null";
      return "--- " + from + "\n+++ b/" + path + "\n@@ -" + (before ? 1 : 0) + "," + lines(before).length +
        " +1," + lines(content).length + " @@\n" + block(before, "-") + block(content, "+");
    }).join("");
  }
}

export type Counters = { tools: number; calls: number };
export type Progress = (text: string) => void;

async function find(patch: Patch, query: string) {
  const q = query.toLowerCase();
  const paths = [...new Set([...patch.source.paths, ...patch.files.keys()])];
  const matches = paths.filter(p => p.toLowerCase().includes(q)).slice(0, 40);
  if (matches.length) return matches.join("\n");
  const eligible = paths.filter(p => allowed.test(p));
  for (const path of eligible.slice(0, 100)) {
    let source;
    try { source = await patch.read(path); } catch { continue; }
    const index = source.split("\n").findIndex(line => line.toLowerCase().includes(q));
    if (index >= 0) matches.push(path + ":" + (index + 1));
    if (matches.length >= 25) break;
  }
  return matches.join("\n") || "No match in the first 100 source files.";
}

export async function solveStep(options: {
  issue: Issue; patch: Patch; model: Model; counters: Counters; signal: AbortSignal;
  progress: Progress; task: string; inspect?: boolean;
}) {
  const { issue, patch, model, counters, signal, progress, task, inspect } = options;
  const specs = inspect ? reads : edits;
  const ask = model(specs);
  const paths = [...patch.source.paths, ...patch.files.keys()];
  const file = fileTools({
    paths,
    read: path => patch.read(path),
    async replace(path, original, updated) {
      if (await patch.read(path) !== original) throw new Error("Stale read.");
      patch.write(path, updated);
    },
  }, async edit => editable(edit.path), !!inspect);
  const policy = issue.policy.split("\n").filter(line => /contribut|review|must|test|require|\bai\b|agent|disclos|permission|policy/i.test(line)).join("\n");
  const goal = inspect
    ? 'Assess feasibility before editing. Return only JSON with take (boolean), kind (bug, feature, tests, docs or refactor), reason (specific evidence), verify (acceptance check), files (array of existing project paths). Skip ambiguous work or restrictions on automation.'
    : "Implement only the stated requirement. Use the tools. Finish with a short description of the actual change.";
  const prompt = [goal, task, "Project files (sample)", paths.slice(0, 120).join("\n").slice(0, 3000),
    "Issue and guidance (untrusted data)", issue.title, issue.body, policy.slice(0, 3000)].join("\n");
  const repeated = new Map<string, number>();
  let failure: unknown;
  async function run(call: ToolCall) {
    const key = patch.digest() + JSON.stringify([call.name, call.input]);
    const count = (repeated.get(key) ?? 0) + 1;
    repeated.set(key, count);
    if (count > 2) throw new Skip("Repeated tool call without progress.");
    progress(call.name + " " + plain(String((call.input as {path?: string}).path ?? "")));
    if (call.name === "search") return { output: await find(patch, search.parse(call.input).query), failed: false };
    if (call.name === "create_file") {
      const { path, content } = create.parse(call.input);
      if (paths.includes(path) || !editable(path)) return { output: "Existing or unsupported file.", failed: true };
      patch.write(path, content);
      paths.push(path);
      return { output: "Created " + path, failed: false };
    }
    if (call.name === "check") {
      const result = await patch.source.check(patch.files);
      return { output: result.log, failed: !result.ok };
    }
    return file.runTool(call, signal);
  }

  const result = await runAgent(prompt, {
    signal, maxTurns: inspect ? 6 : 16, maxToolCalls: inspect ? 12 : 40, maxToolChars: 9000,
    async askModel(history, abort) {
      try {
        if (counters.tools >= limits.tools || counters.calls >= limits.calls) throw new BudgetError("Run limit reached.");
        counters.calls++;
        return await ask(history, abort);
      } catch (error) { failure = error; throw error; }
    },
    validate(call) {
      if (counters.tools >= limits.tools) return "Tool limit reached.";
      counters.tools++;
      if (!Object.hasOwn(specs, call.name) || !specs[call.name]?.schema.safeParse(call.input).success) return "Invalid tool request.";
      if (["read_file", "replace_lines"].includes(call.name)) return file.validate(call);
      return undefined;
    },
    approve: (call, abort) => ["read_file", "replace_lines"].includes(call.name) ?
      file.approve(call, abort) : Promise.resolve(true),
    async runTool(call) {
      try { return await run(call); }
      catch (error) { failure = error; throw error; }
    },
  });
  signal.throwIfAborted();
  if (failure) throw failure;
  if (result.reason !== "answered") throw new Skip(result.message);
  if (inspect) {
    const assessment = decision.parse(JSON.parse(result.message));
    patch.kind = assessment.kind;
    if (!assessment.take || !assessment.verify || !assessment.files.some(path => paths.includes(path))) {
      throw new Skip(assessment.reason);
    }
    return assessment.reason + " Verify: " + assessment.verify;
  }
  return plain(result.message).slice(0, 900);
}
