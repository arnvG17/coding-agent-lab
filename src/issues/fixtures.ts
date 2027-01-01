import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Issue } from "../github/issues.js";
import type { Model } from "../providers/issue-model.js";
import type { Source } from "../tools/issue-worker.js";

type Case = {
  id: string; title: string; body: string; path: string;
  source: string; before: string; fix: string; first?: string;
  test: string; hidden: string;
};
const assert = "import assert from 'node:assert/strict';\n";
const goals = assert + `import { score } from './score.ts';
const winner = { match: 9, id: 17, player: 'Rae' };
assert.equal(score([winner, winner]), 3, 'Reconnecting must keep the score at 3-2');
assert.equal(score([winner, {...winner, id: 18}]), 4);
`;

export const demo: Case = {
  id: "scoreboard", title: "Reconnecting adds a phantom goal",
  body: "In stoppage time the score goes from 2–2 to 3–2. After reconnecting the feed replays the winning goal and shows 4–2. Count each event once per match.",
  path: "score.ts",
  source: `type Goal = {match: number, id: number, player: string};
export function score(events: Goal[]) {
  return 2 + events.length;
}
`,
  before: "  return 2 + events.length;",
  first: "  return 2 + new Set(events.map(goal => goal.id)).size;",
  fix: "  return 2 + new Set(events.map(goal => goal.match + ':' + goal.id)).size;",
  test: goals,
  hidden: goals + "assert.equal(score([winner, {...winner, match: 10}]), 4, 'Event IDs can repeat across matches');",
};

// The reference changes and independent assertions stay outside the model's workspace.
export const cases: Case[] = [
  {
    id: "midnight", title: "Bug · Night trains show a negative wait",
    body: "waitMinutes receives minutes since midnight in a daily schedule. A 00:05 departure at 23:58 is seven minutes away. Preserve same-time departures.",
    path: "train.ts", source: "export function waitMinutes(now: number, departure: number) {\n  return departure - now;\n}\n",
    before: "  return departure - now;", fix: "  return (departure - now + 1440) % 1440;",
    test: assert + "import {waitMinutes as wait} from './train.ts'; assert.equal(wait(12, 16), 4);",
    hidden: assert + "import {waitMinutes as wait} from './train.ts'; assert.equal(wait(1438, 5), 7); assert.equal(wait(41,41),0);",
  },
  {
    id: "mentions", title: "Feature · Filter duplicate mentions",
    body: "Return the first spelling of each handle, deduplicated case-insensitively in encounter order. Keep the input intact.",
    path: "mentions.ts", source: "export function mentions(names: string[]) {\n  return names;\n}\n",
    before: "  return names;", fix: "  return names.filter((name, i) => names.findIndex(n => n.toLowerCase() === name.toLowerCase()) === i);",
    test: assert + "import {mentions} from './mentions.ts'; assert.deepEqual(mentions(['Ada']),['Ada']);",
    hidden: assert + "import {mentions} from './mentions.ts'; const x=['Sol','sol','Li','SOL']; assert.deepEqual(mentions(x),['Sol','Li']); assert.equal(x.length,4);",
  },
  {
    id: "queue", title: "Refactor · Preserve the original playlist",
    body: "Remove destructive array operations from the next-up helper. Preserve the return value and leave the caller's queue unchanged.",
    path: "queue.ts", source: "export function next(queue: string[]) {\n  return queue.shift();\n}\n",
    before: "  return queue.shift();", fix: "  return queue[0];",
    test: assert + "import {next} from './queue.ts'; assert.equal(next(['a','b']),'a');",
    hidden: assert + "import {next} from './queue.ts'; const songs=['A','B']; assert.equal(next([]),undefined); assert.equal(next(songs),'A'); assert.deepEqual(songs,['A','B']);",
  },
  {
    id: "overtime", title: "Tests · Cover overtime at the buzzer",
    body: "Add an assertion to overtime.ts for a tied score at exactly zero seconds remaining. Keep the implementation.",
    path: "overtime.ts", source: assert + "export const extra = (left:number, tied:boolean) => left === 0 && tied;\nassert.equal(extra(1,true), false);\n",
    before: "assert.equal(extra(1,true), false);",
    fix: "assert.equal(extra(1,true), false);\nassert.equal(extra(0,true), true);",
    test: "import './overtime.ts';",
    hidden: assert + `import fs from 'node:fs';
const code=fs.readFileSync('overtime.ts','utf8').replace(/\\s/g,'');
assert.ok(code.includes('extra(0,true)') && code.match(/assert\\./g).length >= 2);
assert.ok(code.includes('left===0&&tied'));`,
  },
  {
    id: "tickets", title: "Docs · Clarify ticket expiry",
    body: "The README says ticket TTL is measured in seconds. The TypeScript helper takes milliseconds. Correct the unit and show one minute as 60000.",
    path: "README.md", source: "# Ticket expiry\nTTL is measured in seconds.\n",
    before: "TTL is measured in seconds.", fix: "TTL is measured in milliseconds. One minute is 60000.",
    test: assert + "import {expires} from './ticket.ts'; assert.equal(expires(100,500),600);",
    hidden: assert + `import fs from 'node:fs'; const doc=fs.readFileSync('README.md','utf8');
assert.match(doc,/milliseconds/i); assert.match(doc,/60[,_]?000/); assert.doesNotMatch(doc,/in seconds/i);`,
  },
];

export function fixture(id: string) {
  const item = [demo, ...cases].find(entry => entry.id === id);
  if (!item) throw new Error("Unknown benchmark case.");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ private: true, type: "module", scripts: { test: "node --experimental-strip-types test.mjs" } }),
    "test.mjs": item.test, [item.path]: item.source,
  };
  if (item.id === "tickets") files["ticket.ts"] = "export const expires = (now: number, ttlMs: number) => now + ttlMs;";
  const issue: Issue = { repo: "fixtures/" + id, number: 42, url: "fixture:" + id, branch: "main",
    sha: "fixture-v1", title: item.title, body: item.body, policy: "", template: "" };
  return { item, files, hidden: item.hidden, issue };
}

export function scripted(item: Case): Model {
  let attempts = 0;
  return tools => async history => {
    if (!tools.replace_lines) return { text: JSON.stringify({ take: true, kind: item.id === "queue" ? "refactor" : "bug",
      reason: "Small reproducible TypeScript task.", verify: "Run the fixture assertions.", files: [item.path] }), calls: [] };
    const last = history.at(-1);
    if (last?.role !== "tool") return { text: "", calls: [
      { id: "read", name: "read_file", input: { path: item.path, start: 1, count: 40 } },
    ] };
    if (last.failed) throw new Error("Fixture tool failed.");
    if (last.callId === "read") {
      const before = attempts > 0 && item.first ? item.first : item.before;
      const after = attempts === 0 && item.first ? item.first : item.fix;
      attempts++;
      const start = item.source.split("\n").indexOf(item.before) + 1;
      return { text: "", calls: [{ id: "patch", name: "replace_lines", input: { path: item.path, start, before, after } }] };
    }
    return { text: "Updated " + item.path + " for " + item.title, calls: [] };
  };
}

// Only exact built-in replay snapshots can execute locally. Paid and remote
// patches always use the isolated worker, even for a fixed benchmark case.
export function replaySource(item: Case, signal: AbortSignal): Source {
  const { files, hidden } = fixture(item.id);
  return {
    paths: Object.keys(files),
    async read(path) { return files[path]!; },
    async close() {},
    async check(changes, independent) {
      const source = changes.get(item.path) ?? item.source;
      const known = [item.source, item.source.replace(item.before, item.fix)];
      if (item.first) known.push(item.source.replace(item.before, item.first));
      if (!known.includes(source) || [...changes.keys()].some(k => k !== item.path)) throw new Error("Unknown replay patch.");
      const dir = await mkdtemp(join(tmpdir(), "issue-replay-"));
      try {
        for (const [name, text] of Object.entries({ ...files, [item.path]: source, "acceptance.mjs": hidden })) {
          await writeFile(join(dir, name), text);
        }
        const script = independent ? "acceptance.mjs" : "test.mjs";
        await promisify(execFile)(process.execPath, ["--experimental-strip-types", script], {
          cwd: dir, signal, timeout: 8000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot },
        });
        return { ok: true, log: script + " passed" };
      } catch (error) {
        signal.throwIfAborted();
        const message = String(error);
        if (!message.includes("AssertionError")) throw new Error("Could not execute the local fixture.");
        return { ok: false, log: message.match(/AssertionError[^\n]+/)?.[0] ?? "Assertion failed" };
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}
