import { z } from "zod";
import { plain } from "../terminal.js";

export const listing = "https://goodfirstissue.dev/language/typescript";
const slug = /^[a-zA-Z0-9][\w-]*\/[a-zA-Z0-9_][\w.-]*$/;

export function parseIssue(text: string) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?(?:[?#].*)?$/i.exec(text.trim());
  if (!match || !slug.test(match[1]!) || !Number.isSafeInteger(Number(match[2]))) {
    throw new Error("Expected https://github.com/OWNER/REPO/issues/123");
  }
  const repo = match[1]!;
  const number = Number(match[2]);
  return { repo, number, url: "https://github.com/" + repo + "/issues/" + number };
}

export function repositories(html: string) {
  const names = new Set<string>();
  for (const match of html.matchAll(/href=["']https:\/\/github\.com\/([^"'?#]+?)\/?["']/gi)) {
    if (slug.test(match[1]!)) names.add(match[1]!);
  }
  return [...names];
}

export type Issue = ReturnType<typeof parseIssue> & {
  title: string; body: string; branch: string; sha: string; policy: string; template: string;
};
export class Skip extends Error {}
export class GitHubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class GitHub {
  constructor(readonly signal: AbortSignal, private token = "") {}

  async api<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "coding-agent-lab" };
    if (this.token) headers.Authorization = "Bearer " + this.token;
    if (body) headers["Content-Type"] = "application/json";
    const response = await fetch("https://api.github.com" + path, {
      headers, method, body: body ? JSON.stringify(body) : undefined, redirect: "error",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      const delay = response.headers.get("retry-after");
      throw new GitHubError(response.status, "GitHub HTTP " + response.status +
        (delay ? " · retry after " + delay + "s" : "") + " on " + path.split("?")[0]);
    }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new Error("Unexpected GitHub response for " + path.split("?")[0]);
    return parsed.data;
  }

  async discover() {
    const response = await fetch(listing, { redirect: "error", signal: AbortSignal.any([this.signal, AbortSignal.timeout(20_000)]) });
    if (!response.ok) throw new Error("Good First Issue returned HTTP " + response.status);
    const names = repositories(await response.text());
    if (!names.length) throw new Error("No repository links found. Try a GitHub issue URL.");
    const urls = new Set<string>();
    // A small group of repo qualifiers fits GitHub's search query length limit.
    for (let i = 0; i < names.length && urls.size < 30 && i < 60; i += 4) {
      const group = names.slice(i, i + 4);
      const query = group.map(r => "repo:" + r).join(" ") +
        ' is:issue is:open no:assignee -linked:pr label:"good first issue","good-first-issue","good first task","beginner"';
      try {
        const hits = await this.api("/search/issues?per_page=30&q=" + encodeURIComponent(query),
          z.object({ items: z.array(z.object({ html_url: z.string() })) }));
        for (const item of hits.items) {
          const { repo, url } = parseIssue(item.html_url);
          if (group.some(s => s.toLowerCase() === repo.toLowerCase())) urls.add(url);
        }
      } catch (error) {
        if (error instanceof GitHubError && error.status === 422) continue;
        if (urls.size && error instanceof GitHubError && [403, 429].includes(error.status)) break;
        throw error;
      }
    }
    return [...urls].slice(0, 30);
  }

  async benchmarkDestination(url: string, files: Record<string, string>) {
    const destination = parseIssue(url);
    const user = await this.api("/user", z.object({ login: z.string() }));
    if (user.login.toLowerCase() !== destination.repo.split("/")[0]?.toLowerCase()) {
      throw new Error("Benchmark publication requires a repository owned by the authenticated user.");
    }
    const issue = await this.inspect(url);
    for (const [path, source] of Object.entries(files)) {
      const actual = await this.document(issue.repo, issue.sha, path);
      if (actual !== source) throw new Error("Benchmark destination differs at " + path);
    }
    return issue;
  }

  async hasVerification(issue: Issue) {
    const root = "/repos/" + issue.repo;
    const workflows = await this.api(root + "/actions/workflows?per_page=100",
      z.object({ workflows: z.array(z.object({ state: z.string() })) }));
    if (workflows.workflows.some(w => w.state === "active")) return true;
    const commit = root + "/commits/" + issue.sha;
    const checks = await this.api(commit + "/check-runs", z.object({ total_count: z.number() }));
    if (checks.total_count) return true;
    return (await this.api(commit + "/status", z.object({ total_count: z.number() }))).total_count > 0;
  }

  private async document(repo: string, ref: string, path: string) {
    const response = await fetch("https://raw.githubusercontent.com/" + repo + "/" + ref + "/" + path, {
      redirect: "error", signal: AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 404) return "";
    if (!response.ok) throw new Error("Cannot verify " + path + " (HTTP " + response.status + ")");
    const body = await response.text();
    if (body.length > 120_000) throw new Skip("Contribution instructions exceed the review limit.");
    return plain(body);
  }

  async inspect(url: string): Promise<Issue> {
    const target = parseIssue(url);
    const { repo, number } = target;
    const root = "/repos/" + repo;
    const item = await this.api(root + "/issues/" + number, z.object({
      title: z.string(), body: z.string().nullable(), state: z.string(), locked: z.boolean(),
      assignees: z.array(z.unknown()), pull_request: z.unknown().optional(), comments: z.number(),
    }));
    if (item.state !== "open" || item.locked || item.pull_request || item.assignees.length) {
      throw new Skip("Only open, unclaimed issues are eligible.");
    }
    const project = await this.api(root, z.object({ archived: z.boolean(), private: z.boolean(),
      disabled: z.boolean(), default_branch: z.string(), language: z.string().nullable() }));
    if (project.private || project.archived || project.disabled) throw new Skip("Repository is unavailable.");
    if (project.language !== "TypeScript") {
      const languages = await this.api(root + "/languages", z.record(z.string(), z.number()));
      if (!languages.TypeScript) throw new Skip("No TypeScript source found.");
    }
    if (item.comments > 100) throw new Skip("Discussion exceeds review limit.");
    const discussion = item.comments ? await this.api(root + "/issues/" + number + "/comments?per_page=100",
      z.array(z.object({ body: z.string() }))) : [];
    if (discussion.some(c => /\b(assign (?:this )?(?:issue )?to me|assign me|claiming|working on (this|it)|i['’]ll (take|work on)|opened (?:a )?pr)\b/i.test(c.body))) {
      throw new Skip("Another contributor has claimed this work.");
    }
    const query = "repo:" + repo + " is:pr is:open in:body #" + number;
    const overlaps = await this.api("/search/issues?q=" + encodeURIComponent(query),
      z.object({ items: z.array(z.object({ body: z.string().nullable() })), incomplete_results: z.boolean() }));
    const reference = new RegExp("(?:#|/issues/)" + number + "(?![0-9])");
    if (overlaps.incomplete_results || overlaps.items.some(pr => reference.test(pr.body ?? ""))) {
      throw new Skip("Possible overlapping pull request.");
    }
    const branch = project.default_branch;
    const { sha } = await this.api(root + "/commits/" + encodeURIComponent(branch),
      z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }));
    const docs = await Promise.all(["CONTRIBUTING.md", ".github/CONTRIBUTING.md", ".github/contributing.md",
      "docs/CONTRIBUTING.md", "README.md", ".github/PULL_REQUEST_TEMPLATE.md", "AGENTS.md",
      "contributing.md", "PULL_REQUEST_TEMPLATE.md", ".github/pull_request_template.md"]
      .map(path => this.document(repo, sha, path)));
    if (!docs.slice(0, 4).some(Boolean)) {
      docs.push(await this.document(repo.split("/")[0] + "/.github", "HEAD", "CONTRIBUTING.md"));
    }
    const policy = docs.join("\n");
    if (/\b(no|forbid\w*|prohibit\w*|avoid|ban\w*|do not|must not|don't|not accept\w*)\b.{0,95}\b(ai|llms?|agents?|copilot)\b|\b(ai|llms?|bots?|copilot)\b.{0,95}\b(disallow\w*|not|banned|forbidden|prohibit\w*|human.only)\b/i.test(policy)) {
      throw new Skip("Project restrictions on AI contributions require human review.");
    }
    if (/must (be assigned|sign (?:a |the )?cla|request approval)|wait for (?:assignment|approval)|ask for assignment first/i.test(policy)) {
      throw new Skip("Maintainer approval or contributor action required.");
    }
    const body = plain([item.body, ...discussion.map(c => c.body)].join("\n")).trim();
    if (body.length < 15) throw new Skip("No actionable issue description.");
    if (body.length > 12000) throw new Skip("Issue discussion exceeds the review budget.");
    return { ...target, title: plain(item.title), body, sha, branch, policy,
      template: docs[5] || docs[8] || docs[9] || "" };
  }
}
