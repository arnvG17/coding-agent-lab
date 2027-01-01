import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { systemDirs } from "./executables.js";
import { plain } from "../terminal.js";
import { Skip, type Issue } from "../github/issues.js";
import { safePart } from "./workspace.js";
import { localSource } from "./local-worker.js";

type Files = Map<string, string>;
export type Check = { ok: boolean; log: string };
export interface Source {
  paths: string[];
  read(path: string): Promise<string>;
  check(changes: Files, hidden?: boolean): Promise<Check>;
  close(): Promise<void>;
}

const image = "node:22.19.0-bookworm-slim";
const docker = process.platform === "win32" ? "docker.exe" : "docker";
const git = process.platform === "win32" ? "git.exe" : "git";
const maxFile = 256 * 1024;
const safeEnv = ["SystemRoot", "TEMP", "TMP", "TMPDIR", "ProgramFiles", "LOCALAPPDATA"];
// Only a failing project command is evidence of a failing test. A Docker
// startup, extraction or timeout error must stop the run, even on a red check.
const checkFailed = 42;
class ProjectCheckFailed extends Error {}

async function execute(program: string, args: string[], cwd: string, signal: AbortSignal,
  input?: Buffer, max = 1024 * 1024, timeout = 90_000) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { PATH: systemDirs(process.cwd()).join(delimiter) };
  for (const key of safeEnv) if (process.env[key]) env[key] = process.env[key];
  if (program === git) Object.assign(env, {
    HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
  });
  if (program === docker) Object.assign(env, { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE });
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, windowsHide: true, shell: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    const data: Buffer[] = [];
    let size = 0;
    let error = "";
    child.once("error", () => reject(new Error(program + " unavailable, interrupted or timed out.")));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) data.push(chunk);
      else child.kill();
    });
    child.stderr.on("data", chunk => { error = (error + chunk.toString()).slice(-2500); });
    child.once("close", code => {
      if (size > max) return reject(new Error("Worker output exceeded the size limit."));
      if (code !== 0) {
        const detail = plain(error || Buffer.concat(data).toString().slice(-2500)).replaceAll(cwd, ".");
        if (program === docker && args[0] === "run" && code === checkFailed) {
          return reject(new ProjectCheckFailed("Project checks failed. " + detail));
        }
        return reject(new Error(program + " failed. " + detail));
      }
      resolve(Buffer.concat(data));
    });
  });
}

function sourcePath(path: string) {
  return path.split("/").every(safePart) && !/[\r\n]/.test(path);
}

export function checkPlan(manifest: string, paths: string[]) {
  const pkg = JSON.parse(manifest);
  const manager = paths.includes("pnpm-lock.yaml") ? "pnpm" : paths.includes("yarn.lock") ? "yarn" : "npm";
  const scripts = ["typecheck", "type-check", "lint", "test", "build"].filter(name =>
    typeof pkg.scripts?.[name] === "string" && !pkg.scripts[name].includes("no test specified"));
  if (!scripts.length) throw new Skip("No supported project checks in package.json.");
  const command = manager === "npm" ? "npm --ignore-scripts" : "corepack " + manager;
  const checks = scripts.map(name => command + " run " + name).join(" && ");
  const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
  if (!dependencies) return { checks, install: "", manifests: [] };
  const lock = manager === "npm" ? "package-lock.json" : manager === "pnpm" ? "pnpm-lock.yaml" : "yarn.lock";
  if (!paths.includes(lock)) throw new Skip("A dependency lockfile is required.");
  if (pkg.workspaces || paths.includes("pnpm-workspace.yaml")) throw new Skip("Workspace install requires a separate reviewed setup.");
  if (pkg.packageManager && !/^(npm|pnpm|yarn)@\d+\.\d+\.\d+(?:\+sha\d+\.[a-f0-9]+)?$/.test(pkg.packageManager)) {
    throw new Skip("Unrecognized package manager version.");
  }
  if (manager === "yarn" && pkg.packageManager && !pkg.packageManager.startsWith("yarn@1.")) {
    throw new Skip("Only Yarn Classic installs are supported.");
  }
  const install = manager === "npm" ? "npm ci --ignore-scripts --no-fund --no-audit" :
    manager === "pnpm" ? "corepack pnpm install --frozen-lockfile --ignore-scripts" :
      "corepack yarn install --frozen-lockfile --ignore-scripts";
  return { checks, install, manifests: ["package.json", lock] };
}

// Both backends read Git objects without checkout, credentials or Git hooks.
export async function openWorker(issue: Issue, signal: AbortSignal,
  fixture?: { files: Record<string, string>; hidden: string }, backend: "local" | "docker" = "docker"): Promise<Source> {
  if (backend === "local" && fixture) return localSource(fixture.files, signal, fixture.hidden);
  const root = await mkdtemp(join(tmpdir(), "issue-lab-"));
  const close = () => rm(root, { recursive: true, force: true, maxRetries: 3 });
  const run = (args: string[], data?: Buffer, max?: number) =>
    execute(git, ["-c", "core.hooksPath=disabled", "-c", "credential.helper=", ...args], root, signal, data, max);

  async function container(archive: Buffer, script: string, install = false) {
    const name = "issue-" + randomUUID();
    const args = ["run", "--rm", "--name", name, "-i", "--read-only",
      "--network", install ? "bridge" : "none", "--user", "1000:1000", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=2g", "--cpus=2",
      "--tmpfs", "/tmp:rw,exec,size=1400m,mode=1777", "--env", "HOME=/tmp", "--env", "CI=true",
      "--env", "COREPACK_ENABLE_DOWNLOAD_PROMPT=0", "--env", "COREPACK_ENABLE_AUTO_PIN=0",
      "--env", "COREPACK_HOME=/tmp/project/.corepack", "--env", "COREPACK_DEFAULT_TO_LATEST=0",
      "--env", "npm_config_registry=https://registry.npmjs.org/", "--env", "npm_config_ignore_scripts=true",
      "--env", "YARN_ENABLE_SCRIPTS=false", image, "sh", "-ec",
      "mkdir /tmp/project && cd /tmp/project && tar --ignore-zeros -xf - && " + script];
    try {
      return await execute(docker, args, root, signal, archive, install ? 192 * 1024 * 1024 : 2 * 1024 * 1024, 180_000);
    } catch (error) {
      await execute(docker, ["rm", "-f", name], root, new AbortController().signal, undefined, 4096, 8000).catch(() => {});
      throw error;
    }
  }

  async function tree(base: string, files: Files) {
    await run(["read-tree", base]);
    for (const [path, content] of files) {
      const hash = (await run(["hash-object", "-w", "--stdin"], Buffer.from(content))).toString().trim();
      await run(["update-index", "--add", "--cacheinfo", "100644", hash, path]);
    }
    return (await run(["write-tree"])).toString().trim();
  }

  try {
    if (backend === "docker") await execute(docker, ["version", "--format", "{{.Server.Version}}"], root, signal)
      .catch(() => { throw new Error("A running Linux Docker engine is required for isolated checks."); });
    await run(["init", "--bare", "--quiet", "--template="]);
    const empty = (await run(["write-tree"])).toString().trim();
    let base = issue.sha;
    if (fixture) base = await tree(empty, new Map(Object.entries(fixture.files)));
    else {
      await run(["fetch", "--quiet", "--no-tags", "--depth=1", "--no-recurse-submodules",
        "https://github.com/" + issue.repo + ".git", issue.sha]);
    }
    const listing = (await run(["ls-tree", "-rz", base], undefined, 8 * 1024 * 1024)).toString();
    if (listing.split("\0").some(line => line.startsWith("120000 ") || line.startsWith("160000 "))) {
      throw new Skip("Linked files or submodules require a reviewed checkout.");
    }
    const paths = listing.split("\0").filter(line => line.startsWith("100644 blob "))
      .map(line => line.slice(line.indexOf("\t") + 1)).filter(sourcePath);
    const read = async (path: string) => {
      if (!paths.includes(path)) throw new Error("Source file not available.");
      const data = await run(["cat-file", "blob", base + ":" + path], undefined, maxFile);
      if (data.includes(0)) throw new Error("Binary file.");
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    };
    if (backend === "local") {
      const names = paths.filter(path => /\.(?:[cm]?[jt]sx?|json|md)$/i.test(path) && !path.endsWith("-lock.json"));
      if (names.length > 300) throw new Skip("Large project requires a focused local test or Docker.");
      let bytes = 0;
      const files: Record<string, string> = Object.create(null);
      for (const path of names) {
        const content = await read(path);
        bytes += Buffer.byteLength(content);
        if (bytes > 6 * 1024 * 1024) throw new Skip("Project exceeds the local check size limit.");
        files[path] = content;
      }
      const source = localSource(files, signal);
      await close();
      return source;
    }
    if (!paths.includes("package.json")) throw new Skip("No root package.json.");
    const plan = checkPlan(await read("package.json"), paths);
    let dependencies = Buffer.alloc(0) as Buffer;
    if (plan.install) {
      // The networked stage receives only declarative metadata. No source, hooks,
      // .npmrc, workspace configuration, git dependencies or arbitrary registries.
      const files: Files = new Map();
      for (const path of plan.manifests) {
        const data = (await run(["cat-file", "blob", base + ":" + path], undefined, 8 * 1024 * 1024)).toString();
        // Strip non-install metadata such as repository, scripts and funding URLs.
        let metadata = data;
        if (path === "package.json") {
          const { name, version, dependencies, devDependencies, optionalDependencies, peerDependencies,
            packageManager, overrides, resolutions } = JSON.parse(data);
          metadata = JSON.stringify({ name, version, dependencies, devDependencies, optionalDependencies,
            peerDependencies, packageManager, overrides, resolutions });
        } else if (path === "package-lock.json") {
          metadata = JSON.stringify(JSON.parse(data), (key, value) => key === "funding" ? undefined : value);
        }
        if (/git\+|git:|github:|file:|link:|workspace:|http:|https:\/\/(?!registry\.(?:npmjs\.org|yarnpkg\.com)\/)/i.test(metadata)) {
          throw new Skip("Dependency metadata requires a reviewed registry setup.");
        }
        files.set(path, metadata);
      }
      const meta = await tree(empty, files);
      const archive = await run(["archive", meta], undefined, 12 * 1024 * 1024);
      dependencies = await container(archive, "mkdir .corepack && " + plan.install +
        " >&2 && tar -cf - node_modules .corepack", true);
    }
    return {
      paths, read, close,
      async check(changes, hidden = false) {
        const files = new Map(changes);
        if (hidden && fixture) files.set("acceptance.mjs", fixture.hidden);
        const snapshot = await tree(base, files);
        const archive = await run(["archive", snapshot], undefined, 80 * 1024 * 1024);
        try {
          const extra = hidden && fixture ? " && node acceptance.mjs" : "";
          const command = "(" + plan.checks + extra + " || exit " + checkFailed + ")";
          const output = await container(Buffer.concat([archive, dependencies]), command);
          return { ok: true, log: plan.checks + " passed. " + plain(output.toString().slice(-1200)) };
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ProjectCheckFailed)) throw error;
          return { ok: false, log: error.message };
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
