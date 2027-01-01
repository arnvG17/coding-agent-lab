import assert from "node:assert/strict";
import test from "node:test";
import { runAgent } from "../dist/core/agent-loop.js";
import { remember } from "../dist/task.js";
import { plain, usageLabel } from "../dist/terminal.js";

const first = { id: "a", name: "read_file", input: {} };
const second = { ...first, id: "b" };
const reply = (...calls) => ({ text: calls.length ? "checking" : "done", calls });

async function run(replies, overrides = {}) {
  const requests = [], actions = [];
  const result = await runAgent("prompt", {
    askModel: async history => { requests.push(history); return replies.shift(); },
    validate: () => undefined,
    approve: async () => true,
    runTool: async call => { actions.push(call.id); return { failed: false, output: "result" }; },
    ...overrides,
  });
  return { ...result, actions, requests, results: result.history.filter(item => item.role === "tool") };
}

test("mixed text and calls are followed by one result per call in order", async () => {
  const result = await run([reply(first, second), reply()]);
  assert.deepEqual(result.actions, ["a", "b"]);
  assert.deepEqual(result.requests[1].slice(2).map(msg => msg.callId), result.actions);
  assert.equal(result.message, "done");
  assert.equal(result.requests[0].length, 1);
});

test("an invalid or duplicated call prevents starting any part of its batch", async () => {
  for (const bad of [first, null, { id: "b" }, { ...second, input: undefined }]) {
    const result = await run([reply(first, bad)]);
    assert.deepEqual(result.actions, []);
    assert.equal(result.reason, "invalid-reply");
  }
});

test("a rejected action is reported without execution", async () => {
  const result = await run([reply(first), reply()], { approve: async () => false });
  assert.deepEqual(result.actions, []);
  assert.equal(result.results[0].failed, true);
  assert.equal(result.results[0].callId, "a");
});

test("an uncertain write stops following actions and never retries", async () => {
  let runs = 0;
  const result = await run([reply(first, second)], {
    runTool: async () => { runs++; throw new Error("internal detail"); },
  });
  assert.equal(runs, 1);
  assert.equal(result.reason, "error");
  assert.match(result.results[0].output, /unknown/);
  assert.match(result.results[1].output, /Skipped/);
});

test("abort during permission review leaves all calls unexecuted and paired", async () => {
  const controller = new AbortController();
  const result = await run([reply(first, second)], {
    signal: controller.signal, approve: async () => { controller.abort(); return true; },
  });
  assert.equal(result.reason, "cancelled");
  assert.deepEqual(result.actions, []);
  assert.equal(result.results.length, 2);
});

test("bounds reserve room for the follow-up before any side effect", async () => {
  for (const options of [{ maxTurns: 1 }, { maxToolCalls: 1 }]) {
    const result = await run([reply(first, second)], options);
    assert.equal(result.reason, "limit");
    assert.deepEqual(result.actions, []);
  }
});

test("the output budget changes only the model's view of a result", async () => {
  const output = "abcdefghij".repeat(4);
  const result = await run([reply(first, second), reply()], {
    maxToolChars: 12, runTool: async () => ({ failed: false, output }),
  });
  const excerpts = result.requests[1].slice(2);
  assert.equal(excerpts.map(item => item.output).join("").length, 12);
  assert.ok(excerpts.every(item => item.truncated));
  assert.ok(result.results.every(item => item.output === output));
});

test("context caps and token usage distinguish cached from missing counts", () => {
  const exchange = { prompt: "p", answer: "a" };
  assert.equal(remember(Array(9).fill(exchange), exchange).length, 4);
  assert.deepEqual(remember([exchange], { prompt: "x".repeat(6001), answer: "a" }), []);
  assert.equal(usageLabel([{ input: 20, cached: 6, output: 3 }]), "20 in (6 cached) · 3 out");
  assert.equal(usageLabel([{ input: 20 }]), "20 in (? cached) · ? out");
  assert.equal(plain("\x1b[2Jvisible\x1b[31m"), "visible");
});
