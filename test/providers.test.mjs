import assert from "node:assert/strict";
import test from "node:test";
import { runAgent } from "../dist/core/agent-loop.js";
import { profiles } from "../dist/providers/profiles.js";
import { liveModel } from "../dist/providers/sdk.js";

// Feed wire-format chunks through the real SDK without contacting any service.
function stream(delta, reason, provider) {
  const usage = { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 };
  const chunk = {
    id: "chatcmpl-1", model: "fixture", created: 1, object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: reason }],
    ...(provider === "groq" ? { x_groq: { usage } } : { usage }),
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

const read = { role: "assistant", tool_calls: [{
  index: 0, type: "function", id: "read-1",
  function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts", start: 1, count: 2 }) },
}] };

for (const [provider, endpoint] of Object.entries({
  ollama: "http://localhost:11434/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
})) {
  test(`${provider} streams one tool round trip and routes only its own key`, async t => {
    const key = provider.toUpperCase() + "_API_KEY";
    const secret = "fake-" + provider;
    const old = process.env[key];
    process.env[key] = secret;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return requests.length === 1 ? stream(read, "tool_calls", provider) : stream({ content: "answer" }, "stop", provider);
    });
    const chunks = [], usage = [], issues = [];
    const askModel = liveModel({ provider, model: "fixture", missing: [] }, ["a.ts"], true, [], {
      onText: s => chunks.push(s), onUsage: s => usage.push(s), onIssue: s => issues.push(s),
    });
    const result = await runAgent("Read @a.ts", {
      askModel, validate: () => undefined, approve: async () => true,
      runTool: async () => ({ failed: false, output: "token from file" }),
    });
    assert.equal(result.reason, "answered", JSON.stringify({ issues, count: requests.length }));
    assert.equal(requests.length, 2);
    const [first, second] = requests;
    assert.equal(first.url, endpoint + "/chat/completions");
    assert.equal(first.headers.get("authorization"), "Bearer " + (provider === "ollama" ? "ollama" : secret));
    assert.deepEqual(first.body.tools.map(tool => tool.function.name), ["read_file"]);
    assert.equal(second.body.messages.at(-1).tool_call_id, "read-1");
    assert.equal(second.body.messages.at(-1).content, "token from file");
    assert.equal(chunks.join(""), "answer");
    assert.equal(usage.length, 2);
    assert.equal(usage[0].input, 31);
    assert.equal(usage[0].output, 7);
  });
}

test("an interrupted stream cannot dispatch even a syntactically valid tool call", async t => {
  t.mock.method(globalThis, "fetch", async () => stream(read, "length"));
  const askModel = liveModel({ provider: "ollama", model: "fixture", missing: [] }, ["a.ts"], false, [], {
    onText() {}, onUsage() {}, onIssue() {},
  });
  const actions = [];
  const result = await runAgent("Try an incomplete response", {
    askModel, validate: () => undefined, approve: async () => true,
    runTool: async call => { actions.push(call); return { failed: false, output: "ran" }; },
  });
  assert.equal(result.reason, "error");
  assert.deepEqual(actions, []);
});

test("profiles never expose credentials and missing keys affect only their own provider", () => {
  const choices = profiles({ GROQ_MODEL: "demo", GROQ_API_KEY: "fake-secret" });
  assert.deepEqual(choices.filter(p => !p.missing.length).map(p => p.provider), ["replay", "groq"]);
  assert.equal(JSON.stringify(choices).includes("fake-secret"), false);
});
