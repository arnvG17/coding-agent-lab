import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { endpoints, type Provider } from "./profiles.js";
import { findProgram, systemDirs } from "../tools/executables.js";

export type Cloud = Exclude<Provider, "replay" | "ollama">;
export const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,199}$/;
const local = new URL(endpoints.ollama).origin;
export const installer = "https://ollama.com/download";

export async function cloudModels(provider: Cloud, key: string, signal: AbortSignal) {
  const init = {
    headers: { Authorization: "Bearer " + key }, redirect: "error" as const,
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  };
  // OpenRouter's model catalog is public. Authenticate the key separately.
  if (provider === "openrouter") {
    const check = await fetch(endpoints[provider] + "/key", init);
    if (!check.ok) return { status: check.status, models: [] };
  }
  const response = await fetch(endpoints[provider] + "/models", init);
  if (!response.ok) return { status: response.status, models: [] };
  const { data } = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await response.json());
  const models = data.map(item => item.id).filter(id => modelId.test(id) &&
    !/embedding|moderation|whisper|dall-e|tts-|transcribe|image-|realtime|audio-/i.test(id));
  return { status: 200, models: [...new Set(models)].sort() };
}

export async function installedModels(signal: AbortSignal) {
  const response = await fetch(local + "/api/tags", {
    redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  if (!response.ok) throw new Error("Cannot list local models.");
  const { models } = z.object({ models: z.array(z.object({
    name: z.string(), remote_host: z.string().optional(),
  })) }).parse(await response.json());
  return models.filter(m => !m.remote_host && isLocalModel(m.name)).map(m => m.name).sort();
}

export function isLocalModel(name: string) {
  return modelId.test(name) && !/(:|-|@)cloud($|:)/i.test(name) && !name.includes("..");
}

export async function findOllama() {
  const win = process.platform === "win32";
  const dirs: string[] = [];
  if (win && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Programs", "Ollama"));
  if (!win) dirs.push("/usr/local/bin", "/usr/bin", "/Applications/Ollama.app/Contents/Resources");
  const root = await realpath(process.cwd());
  return findProgram("ollama", root, systemDirs(root, dirs));
}

// Own only a server started by this session. Never stop a pre-existing server.
export async function startOllama(file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const root = await realpath(process.cwd());
  if (await findOllama() !== file) throw new Error("Ollama installation changed.");
  const env: NodeJS.ProcessEnv = {
    PATH: systemDirs(root).join(delimiter), OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_NO_CLOUD: "1",
  };
  for (const key of ["SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA",
    "APPDATA", "ProgramFiles", "OLLAMA_MODELS", "CUDA_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  signal.throwIfAborted();
  const child = spawn(file, ["serve"], { stdio: "ignore", windowsHide: true, env });
  const stop = () => {
    process.off("exit", stop);
    if (child.exitCode === null && !child.killed) child.kill();
  };
  let failed = false;
  child.once("error", () => { failed = true; });
  try {
    for (let i = 0; i < 30; i++) {
      await delay(400, undefined, { signal });
      if (failed || child.exitCode !== null) break;
      try {
        const models = await installedModels(signal);
        signal.throwIfAborted();
        process.once("exit", stop);
        child.once("close", () => process.off("exit", stop));
        child.unref();
        return { models, stop };
      } catch { signal.throwIfAborted(); }
    }
    throw new Error("Ollama did not start.");
  } catch (error) { stop(); throw error; }
}

export async function openInstaller() {
  const win = process.platform === "win32";
  const program = win ? join(process.env.SystemRoot!, "explorer.exe")
    : process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, [installer], { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

export async function pullModel(model: string, signal: AbortSignal, progress: (message: string) => void) {
  if (!isLocalModel(model)) throw new Error("Invalid model.");
  const response = await fetch(local + "/api/pull", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, stream: true }), signal, redirect: "error",
  });
  if (!response.ok || !response.body) throw new Error("Download failed.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += value ?? "";
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      if (buffer.length > 65536) throw new Error("Oversized download status.");
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error("Download failed.");
        if (event.status === "success") return;
        const percent = event.total && Number.isFinite(event.completed)
          ? " " + Math.floor(100 * event.completed / event.total) + "%" : "";
        progress(String(event.status ?? "Downloading").slice(0, 70) + percent);
      }
      if (done) throw new Error("Incomplete download.");
    }
  } finally { await reader.cancel().catch(() => {}); }
}
