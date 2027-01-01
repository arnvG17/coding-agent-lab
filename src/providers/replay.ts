import { setTimeout as delay } from "node:timers/promises";
import type { AgentOptions } from "../core/agent-loop.js";
import type { Workspace } from "../tools/workspace.js";

const file = "src/audio/export.ts";
const before = "  return Math.floor(seconds) * 1000;";
const after = "  return Math.round(seconds * 1000);";

// Use the same loop, validation, and approvals as a live run. Only the model
// and storage are replaced. Start from a clean fixture on each new prompt.
export function replay(readOnly: boolean, onText: (chunk: string) => void) {
  let source = ["export function toMs(seconds: number) {", before, "}"].join("\n");
  const workspace: Workspace = {
    paths: [file],
    async read() { return source; },
    async replace(_, original, updated, signal) {
      signal.throwIfAborted();
      if (source !== original) throw new Error("Fixture changed.");
      source = updated;
    },
  };

  const askModel: AgentOptions["askModel"] = async (messages, signal) => {
    await delay(150, undefined, { signal });
    const last = messages.at(-1);
    const read = { name: "read_file", input: { path: file, start: 1, count: 3 } };
    if (last?.role !== "tool") return { text: "", calls: [{ id: "read", ...read }] };

    if (last.callId === "read" && !readOnly && !last.failed) {
      const input = { path: file, start: 2, before, after };
      return { text: "", calls: [{ id: "edit", name: "replace_lines", input }] };
    }
    if (last.callId === "edit" && !last.failed) {
      return { text: "", calls: [{ id: "verify", ...read }] };
    }

    let text = "Line 2 drops the fraction. Convert seconds to milliseconds before rounding.";
    if (last.failed) text = "The demo stopped without applying the edit.";
    if (last.callId === "verify" && last.output.includes(after)) {
      text = "The in-memory file now rounds after conversion. 1.5 s gives 1,500 ms. No tests ran.";
    }
    for (const part of text.match(/\S+\s*/g) ?? []) {
      await delay(24, undefined, { signal });
      onText(part);
    }
    return { text, calls: [] };
  };
  return { workspace, askModel };
}
