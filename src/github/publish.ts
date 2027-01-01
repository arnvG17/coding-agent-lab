import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { GitHub, GitHubError, type Issue } from "./issues.js";
import { plain } from "../terminal.js";

export type CI = { state: "pending" | "blocked" | "failed" | "passed"; detail: string };
export type Pull = { number: number; url: string; sha: string };
export interface Publisher {
  submit(files: Map<string, string>, evidence: string): Promise<Pull>;
  checks(pull: Pull): Promise<CI>;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const object = z.object({ sha });
const ref = z.object({ object });
const pull = z.object({ number: z.number(), html_url: z.string().url(), head: object,
  base: z.object({ ref: z.string(), sha }), state: z.string(), merge_commit_sha: sha.nullable() });
const check = z.object({ name: z.string(), conclusion: z.string().nullable(), status: z.string(),
  app: z.object({ id: z.number() }).nullable(), output: z.object({ summary: z.string().nullable() }).optional() });
const status = z.object({ context: z.string(), state: z.string(), description: z.string().nullable() });
const required = z.object({ context: z.string(), integration_id: z.number().nullish() });
const rule = z.object({ type: z.string(), parameters: z.object({
  required_status_checks: z.array(required).optional(),
}).optional() });

export function evaluateChecks(runs: z.infer<typeof check>[], statuses: z.infer<typeof status>[],
  requirements: z.infer<typeof required>[]): CI {
  const results = [
    ...runs.map(item => ({ name: item.name, state: item.conclusion ?? item.status,
      id: item.app?.id, detail: item.output?.summary })),
    ...statuses.map(item => ({ name: item.context, state: item.state, id: undefined, detail: item.description })),
  ];
  const failed = results.find(r => ["failure", "error", "timed_out"].includes(r.state));
  if (failed) return { state: "failed", detail: plain(failed.name + " " + (failed.detail ?? "")).slice(0, 1200) };
  const blocked = results.find(r => ["action_required", "cancelled", "stale", "startup_failure"].includes(r.state));
  if (blocked) return { state: "blocked", detail: blocked.name + " · " + blocked.state };
  const pending = results.find(r => !["success", "neutral", "skipped"].includes(r.state));
  if (pending) return { state: "pending", detail: pending.name + " · " + pending.state };
  for (const need of requirements) {
    if (!results.some(r => r.state === "success" && r.name === need.context &&
      (!need.integration_id || need.integration_id < 0 || need.integration_id === r.id))) {
      return { state: "pending", detail: "Waiting for " + need.context };
    }
  }
  const passed = results.filter(r => r.state === "success" &&
    (requirements.some(req => req.context === r.name) || /ci|test|check|build|lint|verify|docs|e2e|type|unit/i.test(r.name)));
  if (!passed.length) return { state: "pending", detail: "No executed verification check yet." };
  return { state: "passed", detail: passed.map(r => r.name).join(", ") };
}

export class GitHubPublisher implements Publisher {
  private readonly branch: string;
  private readonly root: string;
  private fork = "";
  private head = "";
  private existing?: Pull;

  constructor(private github: GitHub, private issue: Issue) {
    // A second process targeting the same issue and base must contend for this ref.
    this.branch = "issues/" + issue.number + "-" + issue.sha.slice(0, 12);
    this.root = "/repos/" + issue.repo;
  }

  private async ensureFork() {
    const login = (await this.github.api("/user", z.object({ login: z.string().regex(/^[\w-]+$/) }))).login;
    const target = "/repos/" + login + "/" + this.issue.repo.split("/")[1];
    if (target.toLowerCase() === this.root.toLowerCase()) return target;
    const info = z.object({ parent: z.object({ full_name: z.string() }).optional() });
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const repo = await this.github.api(target, info);
        if (repo.parent?.full_name.toLowerCase() !== this.issue.repo.toLowerCase()) {
          throw new Error("Fork name belongs to another project.");
        }
        return target;
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        if (attempt === 0) {
          try { await this.github.api(this.root + "/forks", z.object({}), "POST", { default_branch_only: true }); }
          catch (write) { if (write instanceof GitHubError && write.status < 500) throw write; }
        }
        await wait(2000, undefined, { signal: this.github.signal });
      }
    }
    throw new Error("Fork creation could not be confirmed.");
  }

  async submit(files: Map<string, string>, evidence: string): Promise<Pull> {
    const api = this.github.api.bind(this.github);
    if (!this.fork) {
      const latest = await this.github.inspect(this.issue.url);
      if (latest.sha !== this.issue.sha || latest.policy !== this.issue.policy ||
          latest.body !== this.issue.body || latest.title !== this.issue.title) {
        throw new Error("The issue or target revision changed. Reassess before publication.");
      }
      this.fork = await this.ensureFork();
    }
    const head = this.fork.split("/")[2] + ":" + this.branch;
    const remote = this.fork + "/git/ref/heads/" + this.branch;
    if (!this.head) {
      try {
        await api(remote, ref);
        throw new Error("Issue branch already exists. Check " + head + " before retrying.");
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
      }
    }
    if (this.head && (await api(remote, ref)).object.sha !== this.head) throw new Error("Unexpected remote branch change.");
    const base = await api(this.root + "/git/commits/" + this.issue.sha, z.object({ tree: object }));
    const tree = await api(this.fork + "/git/trees", object, "POST", {
      base_tree: base.tree.sha, tree: [...files].map(([path, content]) => ({ path, content, mode: "100644", type: "blob" })),
    });
    const title = this.issue.title.replace(/[\r\n@]/g, " ").slice(0, 150);
    const commit = await api(this.fork + "/git/commits", object, "POST", {
      message: title, tree: tree.sha, parents: [this.head || this.issue.sha],
    });
    try {
      if (this.head) await api(this.fork + "/git/refs/heads/" + this.branch, ref, "PATCH", { sha: commit.sha, force: false });
      else await api(this.fork + "/git/refs", ref, "POST", { ref: "refs/heads/" + this.branch, sha: commit.sha });
    } catch {
      if ((await api(remote, ref)).object.sha !== commit.sha) throw new Error("Push outcome unknown. Check " + head);
    }
    this.head = commit.sha;
    if (this.existing) return { ...this.existing, sha: commit.sha };

    const body = ["Resolves #" + this.issue.number, "## Changes", evidence,
      "Generated with AI assistance by Coding Agent Lab.", this.issue.template.trim()].filter(Boolean).join("\n\n");
    let created;
    try {
      created = await api(this.root + "/pulls", pull, "POST", { title, body, head, base: this.issue.branch });
    } catch {
      const results = await api(this.root + "/pulls?state=all&head=" + encodeURIComponent(head), z.array(pull));
      if (results.length !== 1) throw new Error("PR outcome unknown. Inspect " + head + " before retrying.");
      created = results[0]!;
    }
    if (created.state !== "open" || created.head.sha !== this.head || created.base.ref !== this.issue.branch) {
      throw new Error("Unexpected PR state. Review " + created.html_url);
    }
    this.existing = { number: created.number, url: created.html_url, sha: this.head };
    return this.existing;
  }

  async checks(current: Pull): Promise<CI> {
    const api = this.github.api.bind(this.github);
    const path = this.root + "/pulls/" + current.number;
    const pr = await api(path, pull);
    if (pr.state !== "open" || pr.head.sha !== current.sha || pr.base.sha !== this.issue.sha) {
      return { state: "blocked", detail: "PR closed or revision changed externally." };
    }
    const branch = encodeURIComponent(pr.base.ref);
    const rules = await api(this.root + "/rules/branches/" + branch, z.array(rule));
    const needed = rules.flatMap(r => r.parameters?.required_status_checks ?? []);
    const info = await api(this.root + "/branches/" + branch, z.object({ protected: z.boolean(),
      protection: z.object({ required_status_checks: z.object({ contexts: z.array(z.string()) }).nullish() }).optional() }));
    const classic = info.protection?.required_status_checks?.contexts;
    if (info.protected && !classic && !rules.length) return { state: "blocked", detail: "Required checks unavailable." };
    for (const context of classic ?? []) needed.push({ context });
    const revisions = pr.merge_commit_sha ? [pr.merge_commit_sha, pr.head.sha] : [pr.head.sha];
    for (const revision of revisions) {
      const root = this.root + "/commits/" + revision;
      const runs = await api(root + "/check-runs?filter=latest&per_page=100",
        z.object({ total_count: z.number(), check_runs: z.array(check) }));
      const statuses = await api(root + "/status?per_page=100",
        z.object({ total_count: z.number(), statuses: z.array(status) }));
      if (runs.total_count > runs.check_runs.length || statuses.total_count > statuses.statuses.length) {
        return { state: "blocked", detail: "Incomplete CI results." };
      }
      if (!runs.total_count && !statuses.total_count) continue;
      const result = evaluateChecks(runs.check_runs, statuses.statuses, needed);
      if (result.state === "passed") {
        const latest = await api(path, pull);
        if (latest.state !== "open" || latest.head.sha !== current.sha || latest.base.sha !== pr.base.sha ||
            latest.merge_commit_sha !== pr.merge_commit_sha) return { state: "pending", detail: "Rechecking PR revision." };
      }
      return result;
    }
    return { state: "pending", detail: "Waiting for CI or fork approval." };
  }
}
