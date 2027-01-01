import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const providers = ["replay", "ollama", "openai", "openrouter", "groq"] as const;
export type Provider = typeof providers[number];
export type Profile = { provider: Provider; model: string; missing: string[] };

// Profiles are safe to display. Credentials are resolved only when making a request.
export function profiles(env = process.env): Profile[] {
  return providers.map(provider => {
    if (provider === "replay") return { provider, model: "Export demo", missing: [] };
    const prefix = provider.toUpperCase();
    const model = env[prefix + "_MODEL"]?.trim() || (provider === "groq" ? groqModel : "");
    const required = model ? [] : [prefix + "_MODEL"];
    if (provider !== "ollama") required.push(prefix + "_API_KEY");
    const saved = env === process.env && !env[prefix + "_API_KEY"]?.trim() &&
      ((provider === "groq" && env.AGENT_USE_SAVED_GROQ_KEY === "1") ||
        (provider === "openai" && env.AGENT_USE_SAVED_OPENAI_KEY === "1")) ? savedKey(provider) : undefined;
    const missing = required.filter(key => !env[key]?.trim() && !(key === prefix + "_API_KEY" && saved));
    const profile = { provider, model, missing };
    if (saved) credentials.set(profile, saved);
    return profile;
  });
}

export const endpoints = {
  groq: "https://api.groq.com/openai/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  ollama: "http://127.0.0.1:11434/v1",
};

// Keep typed credentials out of environment variables, serialized profiles and tool subprocesses.
const credentials = new WeakMap<Profile, string>();
export function keyFor(profile: Profile) {
  return credentials.get(profile) ?? process.env[profile.provider.toUpperCase() + "_API_KEY"]?.trim();
}

export function configured(provider: Provider, model: string, key?: string): Profile {
  const profile = { provider, model, missing: [] };
  if (key && provider !== "ollama" && provider !== "replay") credentials.set(profile, key);
  return profile;
}

export const groqModel = "openai/gpt-oss-120b";
export function issueKey() {
  return process.env.OPENAI_API_KEY?.trim() ||
    (process.env.AGENT_USE_SAVED_OPENAI_KEY === "1" ? savedKey("openai") : undefined);
}

function savedKey(provider: "openai" | "groq") {
  if (process.platform !== "win32" || !process.env.SystemRoot) return;
  const file = join(homedir(), ".coding-agent-lab", provider + ".dpapi");
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384) return;
    const key = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $s=ConvertTo-SecureString (Get-Content -Raw -LiteralPath $env:AGENT_KEY_PATH); " +
      "try { [Console]::Write([System.Net.NetworkCredential]::new('', $s).Password) } finally { $s.Dispose() }"],
      { encoding: "utf8", windowsHide: true, timeout: 8000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"],
        env: { SystemRoot: process.env.SystemRoot, USERPROFILE: homedir(), AGENT_KEY_PATH: file } });
    if (provider === "openai") return /^sk-[a-zA-Z0-9_-]{16,1024}$/.test(key) ? key : undefined;
    return /^gsk_[a-zA-Z0-9_-]{25,150}$/.test(key) ? key : undefined;
  } catch { return undefined; }
}
