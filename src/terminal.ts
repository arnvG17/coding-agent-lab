import { stripVTControlCharacters } from "node:util";
import type { Usage } from "./providers/sdk.js";

// A tool result or model reply must never be interpreted as terminal control input.
export function plain(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function usageLabel(usage: readonly Usage[]): string {
  if (usage.length === 0) return "No usage reported";
  function sum(key: keyof Usage) {
    if (usage.some(item => item[key] === undefined)) return "?";
    return usage.reduce((total, item) => total + (item[key] ?? 0), 0).toLocaleString("en-US");
  }
  return `${sum("input")} in (${sum("cached")} cached) · ${sum("output")} out`;
}
