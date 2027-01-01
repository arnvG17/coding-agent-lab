import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Ledger, limits, pricing } from "../dist/budget/ledger.js";
import { paidModel } from "../dist/providers/issue-model.js";
import { issueKey } from "../dist/providers/profiles.js";
import { cases, demo, fixture, scripted, replaySource } from "../dist/issues/fixtures.js";
import { runIssue } from "../dist/issues/run.js";
import { GitHubPublisher, evaluateChecks } from "../dist/github/publish.js";
import { GitHub, GitHubError, parseIssue, repositories, Skip } from "../dist/github/issues.js";
import { checkPlan, openWorker } from "../dist/tools/issue-worker.js";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { Patch } from "../dist/issues/solver.js";
import { summarize } from "../dist/issues/stats.js";

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), "issue-tests-"));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}
const signal = () => new AbortController().signal;
const sha = "a".repeat(40);
const url = "https://github.com/demo/project/issues/9";
const issue = { ...fixture("midnight").issue, ...parseIssue(url), sha };

test("worker packs the reviewed tree with Git and isolates each check", async t => {
  const original = childProcess.spawn;
  const containers = [];
  let exitCode = 0;
  const mock = t.mock.method(childProcess, "spawn", (program, args, opts) => {
    if (!program.startsWith("docker")) return original(program, args, opts);
    containers.push(args);
    const inspectArchive = "const bytes=require('fs').readFileSync(0); if(bytes.length&&!bytes.includes('train.ts'))process.exit(1)";
    return original(process.execPath, ["-e", inspectArchive + ";process.exit(" + exitCode + ")"], opts);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const source = await openWorker(issue, signal(), fixture("midnight"));
  try {
    const text = await source.read("train.ts");
    assert.match(text, /departure - now/);
    assert.equal((await source.check(new Map([["train.ts", text + "\n"]]), true)).ok, true);
    assert.ok(containers[1].includes("none"));
    assert.ok(containers[1].includes("--read-only"));
    assert.ok(!containers[1].includes("--volume"));
    assert.match(containers[1].at(-1), /\|\| exit 42\)$/);
    exitCode = 42;
    assert.equal((await source.check(new Map())).ok, false);
    exitCode = 125;
    await assert.rejects(source.check(new Map()), /docker(\.exe)? failed/);
  } finally { await source.close(); }
});

test("parse only genuine issue URLs and deduplicate project links", () => {
  assert.equal(parseIssue(url + "#issuecomment-3").url, url);
  for (const invalid of [url.replace("github.com", "github.com.example"), url.replace("issues", "pull"),
    url + "/comments", "https://github.com/../repo/issues/5", "file:///a"]) {
    assert.throws(() => parseIssue(invalid));
  }
  assert.deepEqual(repositories('<a href="https://github.com/owner/one">A</a><a href="https://github.com/owner/one/"><a href="https://github.com/tools/list#top">'), ["owner/one"]);
});

test("offline scoreboard executes real assertions, repairs one simulated PR and saves the final patch", async t => {
  const directory = await temporary(t);
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("Offline"); });
  const result = await runIssue({ target: { kind: "benchmark", id: demo.id }, directory, signal: signal() });
  assert.equal(result.status, "replayed", result.reason);
  assert.equal(result.pr.number, 43);
  assert.equal(result.events.filter(s => s.includes("Submitted PR")).length, 1);
  assert.equal(result.events.filter(s => s.includes("Updated PR")).length, 1);
  assert.match(result.checks.join("\n"), /CI failed[\s\S]*CI passed/);
  assert.match(await readFile(result.patch, "utf8"), /goal.match/);
  assert.equal(JSON.parse(await readFile(result.file)).usage.spent, 0);
  assert.equal(network.mock.callCount(), 0);
});

test("all fixed cases fail their independent baseline and pass the scripted change", async t => {
  const directory = await temporary(t);
  for (const item of cases) {
    const result = await runIssue({ target: { kind: "benchmark", id: item.id }, directory, signal: signal() });
    assert.equal(result.status, "replayed", item.id + " · " + result.reason);
    assert.equal(result.counters.calls, 4);
  }
});

test("two independent ledger handles serialize charges, hold incomplete calls and enforce shared caps", async t => {
  t.mock.method(Date, "now", () => pricing.expires - 1);
  const dir = await temporary(t);
  const first = new Ledger(dir);
  const second = new Ledger(dir);
  const reservation = first.reserve("trial", 12000);
  assert.equal(reservation.cost, 4_960_000);
  assert.throws(() => second.reserve("concurrent", 100));
  assert.throws(() => first.settle(reservation.id, 12001, 1));
  assert.equal(second.usage().held, reservation.cost);
  second.settle(reservation.id, 12000, 50);
  assert.throws(() => first.settle(reservation.id, 12000, 50));
  assert.equal(first.usage().spent, 12000 * pricing.input + 50 * pricing.output);
  assert.throws(() => second.reserve("trial", 149000));
  for (let i = 0; i < 95; i++) {
    const ticket = first.reserve("job-" + i, 150000, 1024);
    first.settle(ticket.id, 150000, ticket.output);
  }
  assert.throws(() => second.reserve("beyond", 160000));
  assert.ok(first.usage().spent < limits.total);
  first.close();
  second.close();
  await rm(join(dir, "issue-budget.sqlite"));
  assert.throws(() => new Ledger(dir), /missing/);
});

test("only one of two processes can reserve the last few cents", async t => {
  const dir = await temporary(t);
  t.mock.method(Date, "now", () => pricing.expires - 1);
  const ledger = new Ledger(dir);
  try {
    for (let i = 0; i < 95; i++) {
      const reservation = ledger.reserve(String(i), 150000, 1024);
      ledger.settle(reservation.id, 150000, 1024);
    }
    const script = `
      import {Ledger,pricing} from './dist/budget/ledger.js';
      Date.now = () => pricing.expires - 1;
      const ledger = new Ledger(process.argv[1]);
      try {
        // With nano pricing only one 80k-token input fits in the remaining credit,
        // even if the ledger reduces the second request to its minimum reply.
        const hold = ledger.reserve(String(process.pid), 80000);
        ledger.settle(hold.id, 80000, hold.output);
        console.log('spent');
      } catch { console.log('held'); }
      finally { ledger.close(); }
    `;
    const results = await Promise.allSettled([1, 2].map(() => promisify(childProcess.execFile)(
      process.execPath, ["--input-type=module", "-e", script, dir], { windowsHide: true })));
    assert.deepEqual(results.map(r => r.value.stdout.trim()).sort(), ["held", "spent"]);
    assert.ok(ledger.usage().spent <= limits.total);
  } finally { ledger.close(); }
});

test("nano stays below the quarter-dollar ceiling even at both token limits", async t => {
  t.mock.method(Date, "now", () => pricing.expires - 1);
  const ledger = new Ledger(await temporary(t));
  try {
    assert.equal(limits.run, 250_000_000);
    for (let i = 0; i < 12; i++) {
      const input = i < 11 ? 13000 : 17000;
      const hold = ledger.reserve("nano", input);
      assert.ok(ledger.usage().spent + ledger.usage().held < limits.run);
      ledger.settle(hold.id, input, 2000);
    }
    assert.deepEqual(ledger.usage("nano"), { calls:12, input:160000, output:24000, spent:62_000_000, held:0 });
    assert.throws(() => ledger.reserve("nano", 1), /limit/);
  } finally { ledger.close(); }
});

test("paid adapter counts the exact request, caps output and holds uncertainty without retry", async t => {
  t.mock.method(Date, "now", () => pricing.expires - 1);
  let ledger;
  t.after(() => ledger?.close());
  ledger = new Ledger(await temporary(t));
  const requests = [];
  const original = process.env.OPENAI_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  });
  process.env.OPENAI_API_KEY = "  test-only-value  ";
  t.mock.method(globalThis, "fetch", async (request, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-only-value");
    assert.equal(options.redirect, "error");
    assert.equal(options.body.includes("test-only-value"), false);
    const body = JSON.parse(options.body);
    requests.push(body);
    if (request.endsWith("/input_tokens")) return Response.json({ input_tokens: 1000 });
    assert.equal(body.max_output_tokens, 2048);
    assert.ok(ledger.usage().held > 0);
    if (requests.length > 2) throw Error("disconnect");
    return Response.json({ status: "completed", usage: { input_tokens: 1000, output_tokens: 20 },
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  });
  const ask = paidModel(issueKey(), ledger, "run", () => {})({});
  const history = [{ role: "user", text: "hello" }];
  assert.equal((await ask(history, signal())).text, "ok");
  assert.deepEqual(requests[0].input, requests[1].input);
  assert.deepEqual(requests[0].tools, requests[1].tools);
  assert.equal(requests[1].model, "gpt-5.4-nano-2026-03-17");
  assert.equal(requests[1].reasoning.effort, "low");
  assert.equal(ledger.usage().spent, 225000);
  await assert.rejects(ask(history, signal()), /held/);
  await assert.rejects(ask(history, signal()), /unavailable/);
  assert.equal(requests.length, 4);
  assert.ok(ledger.usage().held);
});

test("expiry and over-limit counts block generation before transmission", async t => {
  let ledger;
  t.after(() => ledger?.close());
  ledger = new Ledger(await temporary(t));
  const network = t.mock.method(globalThis, "fetch", async () => Response.json({ input_tokens: 160001 }));
  const clock = t.mock.method(Date, "now", () => pricing.expires);
  const ask = paidModel("fake", ledger, "trial", () => {})({});
  await assert.rejects(ask([], signal()), /unavailable/);
  assert.equal(network.mock.callCount(), 0);
  clock.mock.mockImplementation(() => pricing.expires - 1);
  await assert.rejects(ask([], signal()), /limit/);
  assert.equal(network.mock.callCount(), 1);
  assert.ok(network.mock.calls[0].arguments[0].endsWith("/input_tokens"));
  assert.equal(ledger.usage().held, 0);
});

test("a live bug needs regression evidence from the unpatched implementation", async () => {
  const source = { check: async files => ({ ok: files.has("train.ts"), log: "" }) };
  const patch = new Patch(source);
  patch.kind = "bug";
  patch.write("train.ts", "export const fixed = true;");
  await assert.rejects(patch.verifyBehavior(), /regression test/);
  patch.write("train.test.ts", "assert(fixed);");
  await patch.verifyBehavior();
  source.check = async () => ({ ok: true, log: "" });
  await assert.rejects(patch.verifyBehavior(), /already passes/);
});

test("benchmark scores separate replay and unverified reports from passing PRs", () => {
  const sample = { paid: true, publish: true, target: {kind:"solve"}, status:"solved", candidates:[],
    elapsedMs: 9000, usage:{ spent:100000000, held:0 }, checks:[], pr: {sha, url:"example"} };
  const text = summarize([sample, { ...sample, checks:[sha + " · CI passed"] },
    { ...sample, paid:false, publish:false, status:"replayed" }]);
  assert.match(text, /1\/2 PR goals/);
  assert.match(text, /1 offline replays/);
});

test("commit checks require an executed success and all required contexts", () => {
  const run = { name: "test", status: "completed", conclusion: "success", app: { id: 7 } };
  const required = [{ context: "test", integration_id: 7 }];
  assert.equal(evaluateChecks([], [], []).state, "pending");
  assert.equal(evaluateChecks([{ ...run, conclusion: "skipped" }], [], required).state, "pending");
  assert.equal(evaluateChecks([{ ...run, conclusion: "failure" }], [], required).state, "failed");
  assert.equal(evaluateChecks([run], [], [{ context: "lint" }]).state, "pending");
  assert.equal(evaluateChecks([run], [], required).state, "passed");
  assert.equal(evaluateChecks([run], [{ context: "lint", state: "error" }], required).state, "failed");
});

test("publication reconciles a lost PR response, avoids duplicate PRs and rejects stale CI", async () => {
  let creations = 0;
  let head;
  const gh = new GitHub(signal());
  gh.inspect = async () => issue;
  gh.api = async (path, schema, method, body) => {
    const pr = { number: 83, html_url: "https://github.com/demo/project/pull/83", state: "open",
      base: { ref: "main", sha }, head: { sha: head }, merge_commit_sha: null };
    if (path === "/user") return { login: "demo" };
    if (path.includes("/git/commits/")) return { tree: { sha } };
    if (path.endsWith("/git/trees")) return { sha };
    if (path.endsWith("/git/commits")) return { sha: (head ? "c" : "b").repeat(40) };
    if (path.includes("/git/ref")) {
      if (!head && !body) throw new GitHubError(404, "ref unavailable");
      if (body) head = body.sha;
      return { object: { sha: head } };
    }
    if (path.endsWith("/pulls") && method === "POST") { creations++; throw Error("lost response"); }
    if (path.includes("/pulls?")) return [pr];
    if (path.endsWith("/pulls/83")) return pr;
    throw Error("unexpected " + path);
  };
  const publisher = new GitHubPublisher(gh, issue);
  const files = new Map([["train.ts", "fix"]]);
  const first = await publisher.submit(files, "verified");
  const last = await publisher.submit(files, "repaired");
  assert.equal(creations, 1);
  assert.equal(first.number, last.number);
  assert.notEqual(first.sha, last.sha);
  assert.equal((await publisher.checks(first)).state, "blocked");
});

test("discovery skips claimed work, fixes one candidate and stops after a passing PR", async t => {
  const directory = await temporary(t);
  const { item } = fixture("queue");
  const gh = new GitHub(signal());
  gh.discover = async () => [url.replace("/9", "/8"), url, url.replace("/9", "/10")];
  gh.hasVerification = async () => true;
  gh.inspect = async address => {
    if (address !== url) throw new Skip("Claimed");
    return issue;
  };
  let submissions = 0;
  const services = { github: gh, model: scripted(item), worker: async () => replaySource(item, signal()),
    publisher: () => ({
      async submit() { submissions++; return { url: "test", sha, number: 1 }; },
      async checks() { return { state: "passed", detail: "test" }; },
    }) };
  const run = await runIssue({ target: { kind: "discover" }, paid: true, publish: true, directory, signal: signal() }, services);
  assert.equal(run.status, "solved", run.reason);
  assert.equal(submissions, 1);
  assert.deepEqual(run.candidates.map(c => c.decision), ["skip", "completed", "unseen"]);
});

test("an unusable baseline cannot spend tokens or count as a solution attempt", async t => {
  const directory = await temporary(t);
  const gh = new GitHub(signal());
  gh.inspect = async () => issue;
  const model = t.mock.fn(() => { throw Error("unexpected model call"); });
  for (const blocked of [false, true]) {
    const worker = async () => ({
      async check(files) {
        assert.equal(files.size, 0);
        if (blocked) throw Error("Docker timed out");
        return { ok: false, log: "test failed" };
      },
      async close() {},
    });
    const result = await runIssue({ target: { kind: "solve", url }, paid: true, signal: signal(), directory },
      { github: gh, worker, model });
    assert.equal(result.status, blocked ? "blocked" : "skipped", result.reason);
    assert.equal(result.candidates[0].attempted, false);
    assert.equal(result.candidates[0].eligible, false);
    assert.equal(result.counters.calls, 0);
    assert.equal(model.mock.callCount(), 0);
  }
});

test("inspection, cancellation and disabled publication never issue writes or model requests", async t => {
  const directory = await temporary(t);
  const gh = new GitHub(signal());
  gh.inspect = async () => issue;
  const opts = { directory, target: { kind: "solve", url }, signal: signal() };
  assert.equal((await runIssue(opts, { github: gh })).status, "inspected");
  assert.equal((await runIssue({ ...opts, signal: AbortSignal.abort() }, { github: gh })).status, "cancelled");
  assert.equal((await runIssue({ ...opts, publish: true }, { github: gh })).status, "blocked");
  assert.throws(() => checkPlan('{"scripts":{"test":"x"},"dependencies":{"pkg":"1"}}', ["package.json"]), /lockfile/);
});
