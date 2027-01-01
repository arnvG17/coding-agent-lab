import { z } from "zod";
import type { AgentOptions, ToolCall } from "../core/agent-loop.js";
import type { Workspace } from "./workspace.js";

const path = z.string().min(1).max(512);
const line = z.number().int().positive();
export const readSchema = z.strictObject({ path, start: line, count: line.max(80) });
export const editSchema = z.strictObject({
  path, start: line,
  before: z.string().min(1).max(2400),
  after: z.string().max(2400),
});
export type Edit = z.infer<typeof editSchema>;
export type Review = (edit: Edit, signal: AbortSignal) => Promise<boolean>;

// Each task gets its own read snapshots and one-time approvals.
export function fileTools(workspace: Workspace, review: Review, readOnly: boolean) {
  const snapshots = new Map<string, { text: string; start: number; end: number }>();
  const approved = new Map<string, { path: string; original: string; updated: string }>();
  let declined = false;

  function validate(call: ToolCall) {
    const schema = call.name === "read_file" ? readSchema : call.name === "replace_lines" ? editSchema : null;
    if (!schema) return "Unknown tool.";
    const parsed = schema.safeParse(call.input);
    if (!parsed.success) return "Invalid tool arguments.";
    const { path, start } = parsed.data;
    if (!workspace.paths.includes(path)) return "File was not attached.";
    if (call.name === "read_file") return;
    if (readOnly || declined) return "Editing disabled for this task.";

    const { before, after } = editSchema.parse(call.input);
    const snapshot = snapshots.get(path);
    if (!snapshot) return "Read the target lines first.";
    const lines = before.split("\n");
    if (start < snapshot.start || start + lines.length - 1 > snapshot.end ||
        snapshot.text.split(/\r?\n/).slice(start - 1, start - 1 + lines.length).join("\n") !== before) {
      return "Expected lines do not match the most recent read.";
    }
    if (before === after || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff]/.test(before + after)) {
      return "Provide a different replacement using plain text and LF separators.";
    }
    return undefined;
  }

  async function approve(call: ToolCall, signal: AbortSignal) {
    if (call.name === "read_file") return true;
    const edit = editSchema.parse(call.input);
    const original = snapshots.get(edit.path)!.text;
    const lines = original.split(/\r?\n/);
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    if (lines.join(eol) !== original) return false; // Never normalize mixed line endings.
    const replacement = edit.after === "" ? [] : edit.after.split("\n");
    lines.splice(edit.start - 1, edit.before.split("\n").length, ...replacement);
    const updated = lines.join(eol);
    if (!await review(edit, signal)) {
      declined = true;
      return false;
    }
    approved.set(call.id, { path: edit.path, original, updated });
    return true;
  }

  async function runTool(call: ToolCall, signal: AbortSignal) {
    if (call.name === "read_file") {
      const { path, start, count } = readSchema.parse(call.input);
      const text = await workspace.read(path);
      const selected = text.split(/\r?\n/).slice(start - 1, start - 1 + count);
      if (!selected.length) return { failed: true, output: "Start is beyond the file." };
      const output = selected.map((s, i) => `${start + i} | ${s}`).join("\n");
      if (output.length > 8000) return { failed: true, output: "Request a shorter line range." };
      snapshots.set(path, { text, start, end: start + selected.length - 1 });
      return { failed: false, output: `${path}\n${output}` };
    }
    const patch = approved.get(call.id);
    if (!patch) throw new Error("No approved edit.");
    approved.delete(call.id);
    await workspace.replace(patch.path, patch.original, patch.updated, signal);
    snapshots.delete(patch.path);
    return { failed: false, output: `Updated ${patch.path}. Tests have not run.` };
  }

  return { validate, approve, runTool } satisfies Pick<AgentOptions, "validate" | "approve" | "runTool">;
}
