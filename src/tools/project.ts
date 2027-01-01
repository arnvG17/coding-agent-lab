import { lstat, mkdir, opendir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ToolCall } from "../core/agent-loop.js";
import { commandPattern, commandLabel, runCommand } from "./commands.js";
import { fileTools, readSchema, type Edit } from "./files.js";
import { openWorkspace, safePart, type Workspace } from "./workspace.js";

const path = z.string().min(1).max(300).refine(value => value.split("/").every(safePart));
export const directorySchema = z.strictObject({ path });
export const listSchema = z.strictObject({ path: z.union([z.literal("."), path]) });
export const writeSchema = z.strictObject({
  path, content: z.string().max(24000).regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff]*$/),
});
export const commandSchema = z.strictObject({
  path: listSchema.shape.path, command: z.string().max(160).regex(commandPattern),
  timeoutSeconds: z.number().int().min(1).max(180),
});

export type Proposal = Edit | { kind: string; path: string; details: string };
export type ProjectReview = (proposal: Proposal, signal: AbortSignal) => Promise<boolean>;

function parse(call: ToolCall) {
  switch (call.name) {
    case "list_directory": return { kind: call.name, ...listSchema.parse(call.input) } as const;
    case "create_directory": return { kind: call.name, ...directorySchema.parse(call.input) } as const;
    case "write_file": return { kind: call.name, ...writeSchema.parse(call.input) } as const;
    case "run_command": return { kind: call.name, ...commandSchema.parse(call.input) } as const;
    default: throw new Error("Unknown project tool.");
  }
}

async function directory(root: string, path: string) {
  if (await realpath(root) !== root) throw new Error("Workspace root changed.");
  let dir = root;
  for (const part of path === "." ? [] : path.split("/")) {
    dir = join(dir, part);
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir) {
      throw new Error("Invalid directory.");
    }
  }
  return dir;
}

async function list(dir: string) {
  const names: string[] = [];
  let scanned = 0;
  for await (const item of await opendir(dir)) {
    if (++scanned > 500 || names.length >= 80) { names.push("..."); break; }
    if (safePart(item.name) && (item.isDirectory() || item.isFile())) {
      names.push(item.name + (item.isDirectory() ? "/" : ""));
    }
  }
  return names.sort().join("\n").slice(0, 4000) || "(empty)";
}

// Each new file grant lasts one task. Every write and command gets its own review.
export function projectTools(root: string, workspace: Workspace, review: ProjectReview, readOnly: boolean, onPreview?: (url: string) => void) {
  const approved = new Map<string, { action: ReturnType<typeof parse>; manifest?: string }>();
  let declined = false;
  async function confirm(proposal: Proposal, signal: AbortSignal) {
    const ok = await review(proposal, signal);
    if (!ok) declined = true;
    return ok;
  }
  const files = fileTools(workspace, confirm, readOnly);
  const isFile = (call: ToolCall) => ["read_file", "replace_lines"].includes(call.name);
  async function readManifest(dir: string) {
    const name = dir === "." ? "package.json" : dir + "/package.json";
    const local = await openWorkspace(root, [name]);
    return local.read(name);
  }
  const parent = (name: string) => name.split("/").slice(0, -1).join("/") || ".";

  function requestedRead(call: ToolCall) {
    if (call.name !== "read_file" || readOnly || declined) return;
    const args = readSchema.safeParse(call.input);
    if (args.success && path.safeParse(args.data.path).success && !workspace.paths.includes(args.data.path)) {
      return args.data.path;
    }
    return undefined;
  }

  function validate(call: ToolCall) {
    if (requestedRead(call)) return;
    if (call.name === "read_file") return files.validate(call);
    if (readOnly || declined) return "Action disabled for this task.";
    if (isFile(call)) return files.validate(call);
    try { parse(call); } catch { return "Invalid project tool, path or arguments."; }
    return undefined;
  }

  async function approve(call: ToolCall, signal: AbortSignal) {
    const requested = requestedRead(call);
    if (requested) {
      if (!await confirm({ kind: "read_file", path: requested, details: "Share lines from this file with the model for this task." }, signal)) return false;
      signal.throwIfAborted();
      workspace.paths.push(requested);
    }
    if (isFile(call)) return files.approve(call, signal);
    const action = parse(call);
    let details = "";
    let manifest: string | undefined;
    if (action.kind === "write_file") details = action.content;
    if (action.kind === "list_directory") details = "Share file and folder names with the model.";
    if (action.kind === "run_command") {
      let script = "";
      if (action.command.startsWith("npm ")) {
        // Check scripts locally without attaching the manifest to the model.
        manifest = await readManifest(action.path);
        if (action.command !== "npm install") {
          const target = action.command.split(" ").at(-1)!;
          try {
            const scripts = JSON.parse(manifest)?.scripts;
            if (!scripts || !Object.hasOwn(scripts, target) || typeof scripts[target] !== "string") return false;
            script = scripts[target];
            if (!script.trim() || script.length > 2400 || /[\p{Cf}\p{Zl}\p{Zp}]/u.test(script)) return false;
          }
          catch { return false; }
        }
      }
      details = commandLabel(action.command) + (script ? "\nScript " + JSON.stringify(script) : "") + "\nWorking directory " + join(root, action.path)
        + "\nTimeout " + action.timeoutSeconds + "s · May run arbitrary code with your user permissions."
        + "\nOutput goes to the model. Esc stops the process.";
    }
    if (!await confirm({ kind: action.kind, path: action.path, details }, signal)) return false;
    approved.set(call.id, { action, manifest });
    return true;
  }

  async function runTool(call: ToolCall, signal: AbortSignal) {
    if (isFile(call)) return files.runTool(call, signal);
    const permit = approved.get(call.id);
    if (!permit) throw new Error("Missing approval.");
    approved.delete(call.id);
    const { action, manifest } = permit;
    const { path, kind } = action;
    const creates = kind === "write_file" || kind === "create_directory";
    let dir;
    try { dir = await directory(root, creates ? parent(path) : path); }
    catch { return { failed: true, output: "Directory missing or linked." }; }
    signal.throwIfAborted();
    if (kind === "list_directory") return { failed: false, output: path + "\n" + await list(dir) };
    if (kind === "run_command") {
      if (manifest !== undefined && await readManifest(path) !== manifest) {
        return { failed: true, output: "package.json changed during review. Command skipped." };
      }
      return runCommand(dir, action.command, action.timeoutSeconds, signal, onPreview, root);
    }
    const target = join(dir, path.split("/").at(-1)!);
    try {
      if (kind === "create_directory") {
        await mkdir(target);
      } else {
        await writeFile(target, action.content, { flag: "wx", mode: 0o600, signal });
        workspace.paths.push(path);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return { failed: true, output: "Already exists. Nothing overwritten." };
      }
      throw error;
    }
    return { failed: false, output: "Created " + path };
  }
  return { validate, approve, runTool };
}
