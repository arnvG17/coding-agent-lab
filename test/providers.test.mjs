import assert from "node:assert/strict";
import test from "node:test";
import { runAgent } from "../dist/core/agent-loop.js";
import { profiles } from "../dist/providers/profiles.js";
import { liveModel } from "../dist/providers/sdk.js";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projectTools } from "../dist/tools/project.js";
import { openWorkspace } from "../dist/tools/workspace.js";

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
  ollama: "http://127.0.0.1:11434/v1",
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
      assert.equal(init.redirect, "error");
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return requests.length === 1 ? stream(read, "tool_calls", provider) : stream({ content: "answer" }, "stop", provider);
    });
    const chunks = [], usage = [], issues = [];
    const askModel = liveModel({ provider, model: "fixture", missing: [] }, ["a.ts"], true, [], {
      onText: s => chunks.push(s), onUsage: s => usage.push(s), onIssue: s => issues.push(s),
    });
    const result = await runAgent("Read @a.ts", {
      askModel, validate: () => undefined, approve: async () => true,
      runTool: async () => ({ failed: false, output: "token from file " + secret }),
    });
    assert.equal(result.reason, "answered", JSON.stringify({ issues, count: requests.length }));
    assert.equal(requests.length, 2);
    const [first, second] = requests;
    assert.equal(first.url, endpoint + "/chat/completions");
    assert.equal(first.headers.get("authorization"), "Bearer " + (provider === "ollama" ? "ollama" : secret));
    assert.deepEqual(first.body.tools.map(tool => tool.function.name), ["read_file"]);
    assert.equal(second.body.messages.at(-1).tool_call_id, "read-1");
    assert.equal(second.body.messages.at(-1).content, "token from file [redacted]");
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

test("Groq can request a new project without attachments and receive real tool results", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "groq-project-")));
  const old = process.env.GROQ_API_KEY;
  t.after(async () => {
    if (old === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = old;
    await rm(root, { recursive: true, force: true });
  });
  process.env.GROQ_API_KEY = "test-credential";
  const profile = profiles({ GROQ_API_KEY: "test-credential" }).find(p => p.provider === "groq");
  assert.equal(profile.model, "openai/gpt-oss-120b");
  const calls = [
    ["create_directory", { path: "calc" }],
    ["write_file", { path: "calc/index.html", content: "<div>42</div>" }],
  ];
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const next = calls[bodies.length];
    bodies.push(JSON.parse(init.body));
    if (!next) return stream({ content: "Done" }, "stop", "groq");
    return stream({ role: "assistant", tool_calls: [{
      id: "step-" + bodies.length, index: 0, type: "function",
      function: { name: next[0], arguments: JSON.stringify(next[1]) },
    }] }, "tool_calls", "groq");
  });
  const workspace = await openWorkspace(root, []);
  const askModel = liveModel(profile, workspace.paths, false, [], {
    onText() {}, onUsage() {}, onIssue() {},
  });
  const result = await runAgent("Build a calculator", {
    askModel, ...projectTools(root, workspace, async () => true, false),
  });
  assert.equal(result.reason, "answered");
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0].tools.map(t => t.function.name),
    ["read_file", "replace_lines", "list_directory", "create_directory", "write_file", "run_command"]);
  assert.equal(bodies[2].messages.at(-1).content, "Created calc/index.html");
  assert.ok(!JSON.stringify(bodies).includes("test-credential"));
  assert.equal(await readFile(join(root, "calc/index.html"), "utf8"), "<div>42</div>");
});

test("OpenRouter checks its key before listing models and never follows redirects", async t => {
  const { cloudModels } = await import("../dist/providers/discovery.js");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer sample");
    requests.push(url);
    if (requests.length === 1) return new Response(null, { status: 401 });
    return Response.json({ data: [{ id: "vendor/model" }] });
  });
  const signal = new AbortController().signal;
  assert.equal((await cloudModels("openrouter", "sample", signal)).status, 401);
  assert.deepEqual((await cloudModels("openrouter", "sample", signal)).models, ["vendor/model"]);
  assert.deepEqual(requests, ["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/key",
    "https://openrouter.ai/api/v1/models"]);
});

test("Ollama pull parses streamed progress and requires an explicit success event", async t => {
  const { pullModel } = await import("../dist/providers/discovery.js");
  const signal = new AbortController().signal;
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11434/api/pull");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { model: "sample:1b", stream: true });
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of ['{"status":"part', 'ial","total":8,"completed":2}\n', count++ ? "" : '{"status":"success"}']) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(stream);
  });
  const progress = [];
  await pullModel("sample:1b", signal, line => progress.push(line));
  assert.deepEqual(progress, ["partial 25%"]);
  await assert.rejects(pullModel("sample:1b", signal, () => {}), /Incomplete/);
  await assert.rejects(pullModel("sample:cloud", signal, () => {}), /Invalid model/);
  assert.equal(count, 2);
});
