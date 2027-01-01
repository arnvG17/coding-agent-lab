import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { dollars, stateDir } from "../budget/ledger.js";

const report = z.object({
  target: z.object({ kind: z.string() }), status: z.string(), paid: z.boolean(), publish: z.boolean(),
  usage: z.object({ spent: z.number(), held: z.number() }), elapsedMs: z.number(),
  candidates: z.array(z.object({ attempted: z.boolean(), eligible: z.boolean().optional() })),
  checks: z.array(z.string()), pr: z.object({ sha: z.string(), url: z.string() }).optional(),
});

export function summarize(input: unknown[]) {
  const rows = input.map(raw => report.safeParse(raw)).filter(result => result.success).map(result => result.data);
  const output = ["Issue runs · " + rows.length + " reports · " + (input.length - rows.length) + " unreadable"];
  for (const fixed of [true, false]) {
    const group = rows.filter(row => row.paid && (row.target.kind === "benchmark") === fixed);
    if (!group.length) continue;
    const attempts = group.flatMap(row => row.candidates).filter(item => item.attempted).length;
    const eligible = group.flatMap(row => row.candidates).filter(item => item.attempted || item.eligible).length;
    const submitted = group.filter(row => row.publish);
    const solved = submitted.filter(row => row.status === "solved" && row.pr &&
      row.checks.some(check => check.startsWith(row.pr!.sha + " · CI passed")));
    const cost = group.reduce((sum, row) => sum + row.usage.spent + row.usage.held, 0);
    const time = group.reduce((sum, row) => sum + row.elapsedMs, 0);
    const verified = group.filter(row => row.status === "verified").length;
    const repairs = solved.filter(row => row.checks.some(check => check.includes(" · CI failed"))).length;
    output.push((fixed ? "Fixed" : "Live") + " · " + group.length + " paid runs · " + verified + " local-only passes",
      solved.length + "/" + submitted.length + " PR goals · " + repairs + " recovered after CI failure",
      attempts + "/" + eligible + " eligible candidates attempted · " + group.filter(r => r.status === "blocked").length + " blocked",
      dollars(cost) + " spent or held · " + Math.round(time / 1000) + "s total" +
      (solved.length ? " · " + dollars(cost / solved.length) + " per passing PR" : ""));
  }
  output.push(rows.filter(row => row.status === "replayed").length + " offline replays · excluded from model scores");
  return output.join("\n");
}

export async function issueStats() {
  const directory = join(stateDir, "runs");
  const files = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const reports: unknown[] = [];
  for (const file of files) {
    if (!file.isDirectory()) continue;
    try { reports.push(JSON.parse(await readFile(join(directory, file.name, "report.json"), "utf8"))); }
    catch { reports.push(undefined); }
  }
  console.log(summarize(reports));
}
