import { dollars } from "../budget/ledger.js";
import { cases, demo } from "./fixtures.js";
import { historical } from "./historical.js";
import { runIssue, type Target } from "./run.js";
import { issueStats } from "./stats.js";
import { plain } from "../terminal.js";
import { issueKey } from "../providers/profiles.js";

export async function issueCommand(args: string[]) {
  if (args.length === 1 && args[0] === "stats") return issueStats();
  const paid = args.includes("--paid");
  const publish = args.includes("--publish");
  const docker = args.includes("--docker");
  const positional = args.filter(x => x !== "--paid" && x !== "--publish" && x !== "--docker");
  if ((publish && !paid) || positional.length + Number(paid) + Number(publish) + Number(docker) !== args.length) {
    console.error("Use each flag once. --publish requires --paid.");
    process.exitCode = 2;
    return;
  }
  const [action, arg, value] = positional;
  let target: Target;
  if (action === "discover" && positional.length === 1) target = { kind: "discover" };
  else if (action === "solve" && arg && positional.length === 2) target = { kind: "solve", url: arg };
  else if (action === "benchmark" && (positional.length === 1 || (positional.length === 3 && arg === "--case" && value))) {
    const id = value ?? demo.id;
    const ids = [demo, ...cases, historical].map(entry => entry.id);
    if (!ids.includes(id)) {
      console.error("Available cases: " + ids.join(", "));
      process.exitCode = 2;
      return;
    }
    target = { kind: "benchmark", id };
  } else {
    console.error("Choose issue discover, issue solve URL, or issue benchmark [--case ID].");
    process.exitCode = 2;
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  try {
    const report = await runIssue({
      target, paid, publish, backend: docker ? "docker" : "local", signal: controller.signal, key: paid ? issueKey() : undefined,
      token: process.env.GITHUB_TOKEN, benchmarkUrl: process.env.GITHUB_BENCHMARK_ISSUE,
      progress: line => console.log(line),
    });
    console.log(report.status + " · " + report.reason);
    console.log(dollars(report.usage.spent) + " spent · " + dollars(report.usage.held) + " reserved");
    if (report.patch) console.log("Patch · " + plain(report.patch));
    console.log("Report · " + plain(report.file));
    if (!["inspected", "verified", "replayed", "solved"].includes(report.status)) process.exitCode = 1;
  } finally { process.off("SIGINT", stop); }
}
