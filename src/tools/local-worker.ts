import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { Skip } from "../github/issues.js";
import { plain } from "../terminal.js";
import type { Source } from "./issue-worker.js";
import { safePart } from "./workspace.js";

type Files = Record<string, string>;
const run = promisify(execFile);
const tests = /(?:^|\/|[._-])(?:test|spec)\.[cm]?[jt]s$/i;

function runtime(): string {
  // Resolve the pinned runtime from the agent, never from the project or PATH.
  const require = createRequire(import.meta.url);
  const target = process.platform + "-" + process.arch + (process.platform === "linux" ? "-glibc" : "");
  const name = "@deno/" + target;
  const directories = [join(homedir(), ".coding-agent-lab", "runtime", "node_modules", name)];
  try {
    const base = dirname(require.resolve("deno/package.json"));
    directories.push(dirname(require.resolve(name + "/package.json", { paths: [base] })));
  } catch { /* The optional peer is absent. */ }
  for (const dir of directories) {
    try {
      const pkg = require(join(dir, "package.json"));
      if (pkg.name === name && pkg.version === "2.9.10") return join(dir, process.platform === "win32" ? "deno.exe" : "deno");
    } catch { /* Check the next installation. */ }
  }
  throw new Error("Install deno@2.9.10 for local checks or select Docker explicitly.");
}

// Only the agent's launcher is a static entry point. Dynamic imports are
// subject to Deno's read permissions, including their dependency graph.
export function localSource(files: Files, signal: AbortSignal, hidden?: string, options: { runtimeOnly?: boolean } = {}): Source {
  const paths = Object.keys(files);
  if (!paths.some(path => tests.test(path))) throw new Skip("No standalone JavaScript or TypeScript tests found.");
  return {
    paths,
    async read(path) {
      if (!Object.hasOwn(files, path)) throw new Error("Source file not available.");
      return files[path]!;
    },
    async close() {},
    async check(changes, independent = false) {
      signal.throwIfAborted();
      const snapshot = new Map(Object.entries(files));
      for (const [path, content] of changes) snapshot.set(path, content);
      const entries = [...snapshot.keys()].filter(path => tests.test(path));
      if (hidden && independent) {
        snapshot.set("acceptance.mjs", hidden);
        entries.push("acceptance.mjs");
      }
      const root = await mkdtemp(join(tmpdir(), "issue-check-"));
      const cwd = join(root, "source");
      try {
        for (const [name, content] of snapshot) {
          if (!name.split("/").every(safePart) || /[?#%*<>|"]/.test(name)) throw new Skip("Unsafe local file path.");
          const path = join(cwd, name);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content, { flag: "wx", mode: 0o600 });
        }
        const imports = entries.map(path => "await import(" + JSON.stringify("./" + path) + ");").join("\n");
        const runner = "local-runner.mjs";
        const standalone = entries.every(path => path === "test.mjs" || path === "acceptance.mjs") &&
          !/node:test|Deno\.test/.test(snapshot.get("test.mjs") ?? "");
        const launch = standalone
          ? 'try {\n' + imports + '\n} catch(e) { console.error(e); Deno.exit(42); }\nconsole.log("checks completed");'
          : imports;
        await writeFile(join(cwd, runner), launch, { flag: "wx", mode: 0o600 });
        const args = [standalone ? "run" : "test", ...(options.runtimeOnly ? ["--no-check"] : []),
          "--no-prompt", "--no-config", "--no-lock", "--no-remote",
          "--no-npm", "--cached-only", "--deny-import", "--allow-read=.", "--v8-flags=--max-old-space-size=384", runner];
        const env = { SystemRoot: process.env.SystemRoot, DENO_DIR: join(root, "cache"), DENO_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1", TEMP: root, TMP: root, TMPDIR: root, HOME: root, USERPROFILE: root };
        try {
          const { stdout } = await run(runtime(), args, {
            signal, cwd, env, windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024, encoding: "utf8",
          });
          const passed = standalone ? stdout.trimEnd().endsWith("checks completed") : /\b[1-9]\d* passed\b/.test(stdout);
          if (!passed) throw new Error("Local checks did not report any completed tests.");
          return { ok: true, log: "Local Deno checks passed. " + plain(stdout.slice(-900)) };
        } catch (error) {
          signal.throwIfAborted();
          const e = error as { code?: number; killed?: boolean; stdout?: string; stderr?: string };
          if (e.killed) throw new Error("Local worker timed out.");
          const log = plain([e.stdout, e.stderr].join("\n").replaceAll(root, ".").slice(-1800));
          if (/NotCapable|Requires .+ access|Module not found|not a dependency|npm specifier|Could not resolve|Import .* not a dependency/i.test(log)) {
            throw new Skip("Local test requires unsupported permissions or dependencies. " + log.slice(-350));
          }
          if (e.code === 42 && standalone || e.code === 1 && !standalone && /\b[1-9]\d* failed\b/.test(log)) {
            return { ok: false, log };
          }
          if (typeof e.code === "number") throw new Error("Local worker could not run the tests. " + log);
          throw error;
        }
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  };
}
