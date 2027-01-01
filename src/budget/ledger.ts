import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Standard text prices in integer nanodollars. Recheck prices before extending this date.
export const pricing = {
  model: "gpt-5.4-nano-2026-03-17",
  version: "nano-standard-2027-01-01",
  expires: Date.parse("2027-04-01T00:00:00Z"),
  input: 200, output: 1250,
};
export const limits = {
  total: 3_000_000_000, run: 250_000_000, input: 160_000, output: 24_000,
  reply: 2048, calls: 100, tools: 300, minutes: 45, candidates: 3,
};
export const dollars = (n: number) => "$" + (n / 1e9).toFixed(6);
export const stateDir = join(homedir(), ".coding-agent-lab");
export class BudgetError extends Error {}
export type Usage = { input: number; output: number; spent: number; held: number; calls: number };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, spent: 0, held: 0, calls: 0 });

function validCount(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

// SQLite's write lock spans the balance check and reservation, never an HTTP call.
export class Ledger {
  private db: DatabaseSync;
  constructor(directory = stateDir) {
    const marker = join(directory, "budget-initialized");
    const path = join(directory, "issue-budget.sqlite");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const initialized = existsSync(marker);
    if (initialized && !existsSync(path)) throw new BudgetError("Budget database missing. Paid work is locked.");
    const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
    this.db = new sqlite.DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;");
      if (!initialized) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS charges (
          id TEXT PRIMARY KEY, run TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
          cost INTEGER NOT NULL, state TEXT NOT NULL, version TEXT NOT NULL
        ) STRICT`);
        if (!existsSync(marker)) writeFileSync(marker, pricing.version, { flag: "wx", mode: 0o600 });
      }
      this.usage();
    } catch {
      this.db.close();
      throw new BudgetError("Cannot verify the spending ledger. Paid work is locked.");
    }
  }

  close() { this.db.close(); }

  usage(run?: string): Usage {
    const row = this.db.prepare(`SELECT sum(input) AS input, sum(output) AS output,
      sum(CASE WHEN state = 'settled' THEN cost ELSE 0 END) AS spent,
      sum(CASE WHEN state != 'settled' THEN cost ELSE 0 END) AS held, count(*) AS calls
      FROM charges WHERE (? IS NULL OR run = ?)`).get(run ?? null, run ?? null)!;
    return { input: Number(row.input), output: Number(row.output), spent: Number(row.spent),
      held: Number(row.held), calls: Number(row.calls) };
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  reserve(run: string, input: number, requested = limits.reply) {
    const rates = pricing;
    if (!validCount(input) || !input || !validCount(requested) || Date.now() >= rates.expires) {
      throw new BudgetError("Missing token count or expired price schedule.");
    }
    return this.transaction(() => {
      const all = this.usage();
      if (all.held) throw new BudgetError("A paid request is pending or unresolved. Check the ledger.");
      const current = this.usage(run);
      const balance = Math.min(limits.total - all.spent, limits.run - current.spent);
      const output = Math.min(requested, limits.reply, limits.output - current.output,
        Math.floor((balance - input * rates.input) / rates.output));
      if (input + current.input > limits.input || output < 64 || current.calls >= limits.calls) {
        throw new BudgetError("Token, call or spending limit reached.");
      }
      const id = randomUUID();
      const cost = input * rates.input + output * rates.output;
      this.db.prepare("INSERT INTO charges VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .run(id, run, input, output, cost, rates.version);
      return { id, output, cost };
    });
  }

  settle(id: string, input: number, output: number) {
    this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM charges WHERE id=? AND state='pending'").get(id);
      if (!row || row.version !== pricing.version || !validCount(input) || !validCount(output) || input < 1 ||
          input > Number(row.input) || output > Number(row.output)) {
        throw new BudgetError("Unverified usage. Reservation retained and paid calls locked.");
      }
      this.db.prepare("UPDATE charges SET input=?, output=?, cost=?, state='settled' WHERE id=?")
        .run(input, output, input * pricing.input + output * pricing.output, id);
    });
  }
}

export function availableCredit() {
  if (!existsSync(join(stateDir, "budget-initialized")) && !existsSync(join(stateDir, "issue-budget.sqlite"))) {
    return dollars(limits.total);
  }
  try {
    const ledger = new Ledger();
    try {
      const usage = ledger.usage();
      return usage.held ? "locked (pending request)" : dollars(limits.total - usage.spent);
    } finally { ledger.close(); }
  } catch { return "locked"; }
}
