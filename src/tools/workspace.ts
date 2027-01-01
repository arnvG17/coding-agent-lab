import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export type Workspace = {
  paths: readonly string[];
  read(path: string): Promise<string>;
  replace(path: string, original: string, updated: string, signal: AbortSignal): Promise<void>;
};

// Only the user can grant a path, and only for the current prompt.
export function references(prompt: string): string[] {
  const matches = prompt.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/g);
  return [...new Set(Array.from(matches, match => (match[1] ?? match[2])!))];
}

const sensitive = /^(?:\.|node_modules$|id_(?:rsa|dsa|ed25519|ecdsa)|credentials|secrets?\b)|\.(?:key|pem|pfx|p12|env)$/i;
const maxBytes = 256 * 1024;

export async function openWorkspace(root: string, paths: string[]): Promise<Workspace> {
  const base = await realpath(root);
  if (paths.length > 8) throw new Error("Attach at most eight files per request.");

  async function inspect(path: string) {
    const parts = path.split(/[\\/]/);
    if (!paths.includes(path) || isAbsolute(path) || /[:\x00-\x1f]/.test(path) ||
        parts.some(part => !part || sensitive.test(part) || /[. ]$/.test(part))) {
      throw new Error("Use an ordinary, non-hidden file path relative to the project.");
    }

    let file = base;
    for (const part of parts) {
      file = join(file, part);
      if ((await lstat(file)).isSymbolicLink()) throw new Error("Linked paths are disabled.");
    }
    const canonical = await realpath(file);
    const info = await lstat(file);
    if (relative(base, canonical) !== relative(base, resolve(base, file)) ||
        !info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error("Use a regular file under 256 KiB with no extra links.");
    }
    return { file, mode: info.mode };
  }

  async function read(path: string) {
    const { file } = await inspect(path);
    const bytes = await readFile(file);
    if (bytes.length > maxBytes || bytes.includes(0)) throw new Error("Expected a UTF-8 source file.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  async function replace(path: string, original: string, updated: string, signal: AbortSignal) {
    const { file, mode } = await inspect(path);
    const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
    if (Buffer.byteLength(updated) > maxBytes) throw new Error("Edited file is too large.");
    signal.throwIfAborted();
    await writeFile(temp, updated, { flag: "wx", mode });
    try {
      // The user or their editor may have changed the file during approval.
      if (await read(path) !== original) throw new Error("File changed during review.");
      signal.throwIfAborted();
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  for (const path of paths) await inspect(path);
  return { paths, read, replace };
}
