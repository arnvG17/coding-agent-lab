import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { plain, redact } from "../terminal.js";
import { findProgram, npmCli, systemDirs } from "./executables.js";

// Validate the whole command before splitting it. Never pass a shell expression.
export const commandPattern = /^(?:npm (?:install|test|run [\w][\w:.-]*)|node --test|python(?:3)? -m (?:pytest|unittest)|git (?:status --short|diff --stat)|go (?:test|build) \.\/\.\.\.|cargo (?:test|check|build))$/;

export function commandLabel(command: string) {
  if (!commandPattern.test(command)) throw new Error("Unsupported command.");
  if (command === "npm install") return "npm install --ignore-scripts --no-audit --no-fund";
  return command.startsWith("npm ") ? command + " --ignore-scripts" : command;
}

export function runCommand(cwd: string, command: string, seconds: number, signal: AbortSignal, onPreview?: (url: string) => void, root = cwd) {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  const dirs = systemDirs(root);
  const [program, ...args] = commandLabel(command).split(" ");
  const executable = program === "node" || program === "npm" ? process.execPath : findProgram(program!, root, dirs);
  if (!executable) return { failed: true, output: "No system installation found for " + program };
  if (program === "npm") {
    const npm = npmCli(root, dirs);
    if (!npm) return { failed: true, output: "Could not find npm. Install npm with Node.js." };
    args.unshift(npm);
  }

  // Approved project scripts can still execute arbitrary code.
  const env: NodeJS.ProcessEnv = { PATH: dirs.join(delimiter) };
  for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR",
    "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "npm_config_cache", "npm_config_offline"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(executable, args, {
    cwd, env, shell: false, detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });

  return new Promise<{ output: string; failed: boolean }>((resolve, reject) => {
    let tail = "";
    let stopped = "";
    let previewShown = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", chunk => {
        tail = (tail + chunk).slice(-6000);
        if (command !== "npm run dev" || previewShown) return;
        const url = plain(tail).match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
        if (url) {
          previewShown = true;
          onPreview?.("Temporary preview " + url);
        }
      });
    }
    function stop() {
      if (!child.pid || stopped) return;
      stopped = signal.aborted ? "Cancelled" : "Timed out";
      if (windows) {
        function stopParentOnly() {
          child.kill();
          child.stdout.destroy();
          child.stderr.destroy();
          reject(new Error("Could not confirm descendant termination."));
        }
        const kill = spawn(join(process.env.SystemRoot!, "System32/taskkill.exe"),
          ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        kill.once("error", stopParentOnly);
        kill.once("exit", code => { if (code !== 0) stopParentOnly(); });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
      }
    }
    const timer = setTimeout(stop, seconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code, reason) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      const status = stopped || (code === null ? "Signal " + reason : "Exit " + code);
      const log = redact(tail).replaceAll(cwd, ".").replaceAll(process.cwd(), ".");
      resolve({ failed: !!stopped || code !== 0, output: status + " · " + commandLabel(command) + "\n" + log });
    });
  });
}
