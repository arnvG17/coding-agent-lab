import { stripVTControlCharacters } from "node:util";
import type { Usage } from "./providers/sdk.js";

// A tool result or model reply must never be interpreted as terminal control input.
export function plain(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

// Best effort only. A user must still review what they share with a provider.
export function redact(text: string, ...secrets: (string | undefined)[]) {
  let result = plain(text);
  for (const secret of [...secrets, process.env.OPENAI_API_KEY, process.env.GROQ_API_KEY,
    process.env.OPENROUTER_API_KEY, process.env.GITHUB_TOKEN, process.env.NPM_TOKEN]) {
    if (secret && secret.length >= 8) result = result.replaceAll(secret, "[redacted]");
  }
  return result.replace(/\b(?:gh[pousr]_|github_pat_|sk-|gsk_|npm_)[\w-]{16,}/g, "[redacted]")
    .replace(/\bBearer[ \t]+\S+/gi, "Bearer [redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]");
}

export function usageLabel(usage: readonly Usage[]): string {
  if (usage.length === 0) return "No usage reported";
  function sum(key: keyof Usage) {
    if (usage.some(item => item[key] === undefined)) return "?";
    return usage.reduce((total, item) => total + (item[key] ?? 0), 0).toLocaleString("en-US");
  }
  return `${sum("input")} in (${sum("cached")} cached) · ${sum("output")} out`;
}
