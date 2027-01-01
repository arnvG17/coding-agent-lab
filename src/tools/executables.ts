import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";

const windows = process.platform === "win32";

function outside(root: string, path: string) {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
}

// npm and npx prepend local node_modules/.bin directories. Never select a
// project's binaries as the agent's own Git, Docker, Ollama or npm launcher.
export function systemDirs(root: string, extra: string[] = []) {
  const dirs = new Set<string>();
  for (const dir of [...(process.env.PATH ?? "").split(delimiter), ...extra]) {
    if (!isAbsolute(dir) || /(?:^|[\\/])node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue;
    try {
      const resolved = realpathSync.native(dir);
      if (outside(root, resolved) && statSync(resolved).isDirectory()) dirs.add(resolved);
    } catch { /* missing PATH entry */ }
  }
  return [...dirs];
}

export function findProgram(name: string, root: string, dirs: string[]) {
  for (const dir of dirs) {
    const file = join(dir, windows ? name + ".exe" : name);
    try {
      const resolved = realpathSync.native(file);
      if (!outside(root, resolved) || !statSync(resolved).isFile()) continue;
      accessSync(resolved, constants.X_OK);
      // Keep the original executable name for toolchain shims such as rustup.
      return file;
    } catch { /* try the next system directory */ }
  }
  return undefined;
}

export function npmCli(root: string, dirs: string[]) {
  const node = dirname(process.execPath);
  const candidates = [
    join(node, "node_modules/npm/bin/npm-cli.js"),
    join(node, "../lib/node_modules/npm/bin/npm-cli.js"),
    ...dirs.map(dir => join(dir, windows ? "node_modules/npm/bin/npm-cli.js" : "npm")),
  ];
  for (const candidate of candidates) {
    try {
      const path = realpathSync.native(candidate);
      if (outside(root, path) && /[\\/]npm[\\/]bin[\\/]npm-cli\.js$/i.test(path) && statSync(path).isFile()) return path;
    } catch { /* try the next installation */ }
  }
  return undefined;
}
