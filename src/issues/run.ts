import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { BudgetError, Ledger, dollars, emptyUsage, limits, pricing, stateDir } from "../budget/ledger.js";
import { GitHub, Skip, parseIssue, type Issue } from "../github/issues.js";
import { GitHubPublisher, type Publisher, type Pull } from "../github/publish.js";
import { paidModel, type Model } from "../providers/issue-model.js";
import { plain, redact as scrub } from "../terminal.js";
import { openWorker, type Source } from "../tools/issue-worker.js";
import { demo, fixture, replaySource, scripted } from "./fixtures.js";
import { historical, historicalIssue, historicalSource } from "./historical.js";
import { Patch, solveStep, type Progress } from "./solver.js";

export type Target = { kind: "discover" } | { kind: "solve"; url: string } | { kind: "benchmark"; id: string };
export type Options = {
  target: Target; signal: AbortSignal; paid?: boolean; publish?: boolean;
  backend?: "local" | "docker";
  key?: string; token?: string; benchmarkUrl?: string; progress?: Progress; directory?: string;
};
export type Outcome = "inspected" | "replayed" | "verified" | "solved" | "skipped" |
  "blocked" | "limit" | "cancelled" | "failed";
type Candidate = { url: string; decision: string; reason: string; attempted: boolean; eligible: boolean };
type Services = {
  github?: GitHub;
  model?: Model;
  worker?: (issue: Issue, signal: AbortSignal) => Promise<Source>;
  publisher?: (issue: Issue) => Publisher;
  pollMs?: number;
};

function simulatedPR(patch: Patch): Publisher {
  return {
    async submit() { return { number: 43, url: "simulation:PR-43", sha: patch.digest() }; },
    async checks() {
      const result = await patch.source.check(patch.files, true);
      return { state: result.ok ? "passed" : "failed", detail: result.log };
    },
  };
}

function messageOf(error: unknown) {
  return error instanceof Error ? plain(error.message).slice(0, 600) : "Unexpected error.";
}

export async function runIssue(options: Options, services: Services = {}) {
  const { target, paid = false, publish = false } = options;
  const redact = (text: string) => scrub(text, options.key, options.token);
  const id = randomUUID();
  const started = Date.now();
  const deadline = AbortSignal.timeout(limits.minutes * 60_000);
  const signal = AbortSignal.any([options.signal, deadline]);
  const github = services.github ?? new GitHub(signal, publish ? options.token : undefined);
  const archived = target.kind === "benchmark" && target.id === historical.id;
  const fixed = target.kind === "benchmark" && !archived ? fixture(target.id) : undefined;
  const offline = !!fixed && !paid;
  let destination: Issue | undefined;
  const directory = join(options.directory ?? join(stateDir, "runs"), id);
  const candidates: Candidate[] = [];
  const counters = { calls: 0, tools: 0 };
  const report = {
    id, target: target.kind === "solve" ? { kind: target.kind } : target,
    candidates, counters, paid, publish, started: new Date(started).toISOString(),
    model: offline ? "scripted" : paid ? pricing.model : "inspection",
    backend: paid ? options.backend ?? "local" : undefined,
    pricing: paid ? pricing.version : undefined, usage: emptyUsage(), elapsedMs: 0,
    status: "failed" as Outcome, reason: "", checks: [] as string[], events: [] as string[],
    base: "", issue: "", patch: "", digest: "", pr: undefined as Pull | undefined, file: join(directory, "report.json"),
  };
  const log: Progress = text => {
    const entry = redact(text).replace(/[\r\n]+/g, " ").slice(0, 350);
    report.events.push(entry);
    options.progress?.(entry);
  };
  let ledger: Ledger | undefined;
  let current: Patch | undefined;
  const finish = (status: Outcome, reason: string) => {
    report.status = status;
    report.reason = redact(reason);
  };
  const updateUsage = () => {
    if (!ledger) return;
    report.usage = ledger.usage(id);
    const { spent, held } = report.usage;
    log(dollars(spent) + " spent · " + dollars(held) + " held · " + dollars(limits.run - spent - held) + " left");
  };

  async function work(issue: Issue, patch: Patch, model: Model, candidate: Candidate) {
    // Prove that the original project runs in isolation before spending any tokens.
    const baseline = await patch.source.check(patch.files);
    log("Baseline · " + baseline.log);
    if (!baseline.ok && fixed?.item.id !== demo.id) throw new Skip("Project baseline failed. " + baseline.log.slice(-300));
    if (target.kind === "benchmark" && (await patch.source.check(patch.files, true)).ok) {
      throw new Error("Invalid case. Baseline already passes.");
    }
    candidate.eligible = true;
    const step = (task: string, inspect = false) => solveStep({
      issue, patch, model, task, inspect, signal, counters, progress: log,
    });
    const assessment = await step("Inspect the repository and identify a feasible change.", true);
    candidate.reason = assessment;
    candidate.decision = "take";
    log("Feasible · " + assessment);
    candidate.attempted = true;
    const requireTest = target.kind !== "benchmark" && (patch.kind === "bug" || patch.kind === "feature");
    const common = "Acceptance criteria: " + assessment + "\nBaseline: " + baseline.log.slice(-1000) +
      (requireTest ? "\nAdd a focused regression test in a test file that fails without your implementation." : "");
    let next = common;
    let repairs = 0;
    let retries = 0;
    let publisher: Publisher | undefined;
    const attempts = new Set<string>();
    for (;;) {
      signal.throwIfAborted();
      const summary = await step(next);
      patch.review();
      const hash = patch.digest();
      if (attempts.has(hash)) throw new Skip("No progress since the last verification.");
      attempts.add(hash);
      log("Verifying " + [...patch.files.keys()].join(", "));
      let check = await patch.source.check(patch.files);
      if (check.ok && target.kind === "benchmark" && (!offline || publish)) {
        const independent = await patch.source.check(patch.files, true);
        if (!independent.ok) check = { ok: false, log: "Independent acceptance test failed." };
      } else if (check.ok && target.kind !== "benchmark") {
        try { await patch.verifyBehavior(); }
        catch (error) {
          if (!(error instanceof Skip)) throw error;
          check = { ok: false, log: error.message };
        }
      }
      report.checks.push(hash + " · " + (check.ok ? "passed" : "failed") + " · " + check.log.slice(0, 300));
      if (!check.ok) {
        log("Verification failed · " + check.log);
        if (retries++ >= 2) throw new Skip("Local verification failed after two corrections.");
        next = common + "\nFix the current patch. Last diagnostic: " + check.log.slice(-1400);
        continue;
      }
      log("Local verification passed" + (fixed?.item === demo ? " · Score 3–2" : ""));
      if (!publish && !offline) return finish("verified", "Verified locally. Publication disabled.");
      signal.throwIfAborted();
      if (!publisher) {
        publisher = services.publisher?.(issue) ?? (publish ? new GitHubPublisher(github, destination ?? issue) : simulatedPR(patch));
      }
      // As soon as we start writing remotely, never switch to a different candidate.
      candidate.decision = "publishing";
      const evidence = redact(summary).replace(/[@<>]/g, "") + "\n\nFiles: " + [...patch.files.keys()].join(", ") +
        "\n\nVerification: " + check.log.split(" passed.")[0]!.slice(0, 160) + " passed locally.";
      report.pr = await publisher.submit(patch.files, evidence);
      const pull = report.pr;
      log((repairs ? "Updated PR " : "Submitted PR ") + pull.url);
      let polls = 0;
      for (;;) {
        signal.throwIfAborted();
        const ci = await publisher.checks(pull);
        log("CI " + ci.state + " · " + ci.detail);
        report.checks.push(pull.sha + " · CI " + ci.state + " · " + ci.detail.slice(0, 260));
        if (ci.state === "passed") {
          candidate.decision = "completed";
          return finish(!publish ? "replayed" : "solved", !publish ?
            "Offline replay passed on one simulated PR." : "Submitted PR and CI passed on the current revision.");
        }
        if (ci.state === "blocked") return finish("blocked", ci.detail);
        if (ci.state === "failed") {
          if (repairs++ >= 2) return finish("failed", "CI still failing after two repairs.");
          next = common + "\nAddress this CI failure on the same PR: " + ci.detail;
          break;
        }
        if (++polls >= 30) return finish("blocked", "CI unverified. " + ci.detail);
        await wait(services.pollMs ?? Math.min(polls * 5000, 30000), undefined, { signal });
      }
    }
  }

  async function start() {
    signal.throwIfAborted();
    if (target.kind === "solve") parseIssue(target.url);
    if (publish && !paid) throw new Error("Live publication requires --paid.");
    if (publish && target.kind === "benchmark" && (!options.benchmarkUrl || fixed?.item === demo)) {
      throw new Error("Use a fixed case and configure GITHUB_BENCHMARK_ISSUE for controlled publication.");
    }
    if (paid && fixed?.item === demo) throw new Error("The scoreboard demo is offline only.");
    if (paid && !options.key && !services.model) throw new Error("OpenAI key required for paid runs.");
    if (publish && !options.token && !services.publisher) throw new Error("Set GITHUB_TOKEN to publish.");
    if (paid && !services.model) ledger = new Ledger();
    const model = services.model ?? (fixed && !paid ? scripted(fixed.item) :
      ledger ? paidModel(options.key!, ledger, id, updateUsage) : undefined);
    log(fixed ? fixed.item.title : target.kind === "discover" ? "Finding TypeScript issues…" : "Checking GitHub issue…");
    const snapshot = archived ? await historicalSource(signal) : fixed;
    if (snapshot && publish) {
      if (archived && !paid) throw new Error("Use --paid to attempt the historical case.");
      destination = await github.benchmarkDestination(options.benchmarkUrl!, snapshot.files);
      log("Controlled benchmark destination · " + destination.url);
    }
    const urls = target.kind === "discover" ? await github.discover() :
      [target.kind === "solve" ? parseIssue(target.url).url : archived ? historicalIssue.url : fixed!.issue.url];
    for (const url of urls) candidates.push({ url, decision: "unseen", reason: "", attempted: false, eligible: false });
    for (const candidate of candidates) {
      signal.throwIfAborted();
      if (candidates.filter(c => c.attempted).length >= limits.candidates) break;
      let source: Source | undefined;
      try {
        current = undefined;
        candidate.decision = "assessing";
        const issue = archived ? historicalIssue : fixed?.issue ?? await github.inspect(candidate.url);
        report.issue = issue.url;
        report.base = issue.sha;
        log(issue.url + " · " + issue.title);
        if (publish && !await github.hasVerification(destination ?? issue)) {
          throw new Skip("No active workflow or recent CI evidence.");
        }
        if (!model) {
          candidate.decision = "inspect";
          candidate.reason = archived ? "Loaded frozen source at " + issue.sha + ". " + issue.body :
            "Passed metadata checks. Implementation feasibility still needs a worker and model.";
          return finish("inspected", candidate.reason);
        }
        source = services.worker ? await services.worker(issue, signal) :
          offline ? replaySource(fixed!.item, signal) : await openWorker(issue, signal, snapshot, options.backend ?? "local");
        current = new Patch(source);
        return await work(issue, current, model, candidate);
      } catch (error) {
        if (!(error instanceof Skip) || candidate.decision === "publishing") throw error;
        candidate.reason = messageOf(error);
        candidate.decision = candidate.attempted ? "failed" : "skip";
        log("Skipped " + candidate.url + " · " + candidate.reason);
      } finally { await source?.close(); }
    }
    const last = candidates.filter(c => c.reason).at(-1);
    finish(candidates.some(c => c.attempted) ? "failed" : "skipped", last?.reason || "No suitable issue found.");
  }

  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await start();
  } catch (error) {
    if (options.signal.aborted) finish("cancelled", "Cancelled by user.");
    else if (deadline.aborted) finish("limit", "Time limit reached.");
    else finish(error instanceof BudgetError ? "limit" : "blocked", messageOf(error));
  } finally {
    if (ledger) {
      try { updateUsage(); } finally { ledger.close(); }
    }
  }
  report.elapsedMs = Date.now() - started;
  if (current?.files.size) {
    report.digest = current.digest();
    report.patch = join(directory, "change.patch");
    await writeFile(report.patch, current.diff(), { flag: "wx", mode: 0o600 });
  }
  const json = JSON.stringify(report, (_, value) => typeof value === "string" ? redact(value) : value, 2);
  await writeFile(report.file, json + "\n", { flag: "wx", mode: 0o600 });
  return report;
}
