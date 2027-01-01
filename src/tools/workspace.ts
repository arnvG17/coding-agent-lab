import { randomUUID } from "node:crypto";
import { constants, lstat, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

export type Workspace = {
  paths: string[];
  read(path: string): Promise<string>;
  replace(path: string, original: string, updated: string, signal: AbortSignal): Promise<void>;
};

// Explicit references grant a file for this prompt. Other reads need review.
export function references(prompt: string): string[] {
  const matches = prompt.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/g);
  return [...new Set(Array.from(matches, match => (match[1] ?? match[2])!))];
}

const sensitive = /^(?:\.|node_modules$|id_(?:rsa|dsa|ed25519|ecdsa)|credentials|secrets?\b|service[-_]?account.*\.json$)|\.(?:key|pem|pfx|p12|jks|keystore|kdbx|ppk)$|\.env(?:\.|$)/i;
export function safePart(part: string) {
  return !!part && !sensitive.test(part) && !/[. ]$|[<>?"*|:\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(part)
    && !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part);
}
const maxBytes = 256 * 1024;

export async function openWorkspace(root: string, paths: string[]): Promise<Workspace> {
  const base = await realpath(root);
  if (paths.length > 8) throw new Error("Attach at most eight files per request.");

  async function inspect(path: string) {
    const parts = path.split(/[\\/]/);
    if (!paths.includes(path) || isAbsolute(path) || /[:\x00-\x1f]/.test(path) ||
        parts.some(part => !safePart(part))) {
      throw new Error("Use an ordinary, non-hidden file path relative to the project.");
    }

    let file = base;
    for (const part of parts) {
      file = join(file, part);
      if ((await lstat(file)).isSymbolicLink()) throw new Error("Linked paths are disabled.");
    }
    const canonical = await realpath(file);
    const info = await lstat(file);
    if (canonical !== file ||
        !info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error("Use a regular file under 256 KiB with no extra links.");
    }
    return { file, info };
  }

  async function read(path: string) {
    const { file, info } = await inspect(path);
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.nlink !== 1 || current.dev !== info.dev || current.ino !== info.ino ||
          current.size > maxBytes || await realpath(file) !== file) throw new Error("File changed during open.");
      // Bound reads even when a writer appends data after stat().
      const bytes = Buffer.alloc(current.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const text = bytes.subarray(0, used);
      if (used !== current.size || text.includes(0)) throw new Error("Expected a stable UTF-8 source file.");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
    } finally { await handle.close(); }
  }

  async function replace(path: string, original: string, updated: string, signal: AbortSignal) {
    const { file, info } = await inspect(path);
    const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
    if (Buffer.byteLength(updated) > maxBytes) throw new Error("Edited file is too large.");
    signal.throwIfAborted();
    await writeFile(temp, updated, { flag: "wx", mode: info.mode & 0o777 });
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
