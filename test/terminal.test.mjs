import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { createElement } from "react";
import { profiles } from "../dist/providers/profiles.js";
import { ProviderSetup } from "../dist/tui/setup.js";
import * as services from "../dist/providers/discovery.js";
import { App } from "../dist/tui/app.js";

// Give Ink keyboard input and capture whole frames, without a real terminal or API key.
async function terminal(t, columns = 80, setup) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, ref() {}, unref() {}, setRawMode() {},
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 25 });
  let frame = "", history = "";
  stdout.on("data", chunk => {
    const text = stripVTControlCharacters(chunk.toString());
    if (text) { frame = text; history += text; }
  });

  const network = t.mock.method(globalThis, "fetch", setup?.fetch ?? (async () => { throw new Error("Offline only"); }));
  const options = profiles({});
  const element = setup?.local ? createElement(ProviderSetup, {
    profiles: options, initial: options[1], services: { ...services, ...setup.local },
    onServer: setup.onServer ?? (() => {}), onConnect: setup.onConnect ?? (() => {}),
  }) : createElement(App, { initial: setup ? undefined : options[0], profiles: options });
  const app = render(element, {
    stdin, stdout, interactive: true, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  t.after(() => {
    app.unmount();
    app.cleanup();
    if (!setup?.fetch) assert.equal(network.mock.callCount(), 0);
    assert.doesNotMatch(history, /fake-secret/);
  });

  async function expectFrame(pattern) {
    const deadline = Date.now() + 4000;
    while (!pattern.test(frame) && Date.now() < deadline) await wait(10);
    assert.match(frame, pattern);
    return frame;
  }

  await expectFrame(setup ? setup.first ?? /Choose a provider/ : /build mode .*offline demo/);
  return async (key, pattern) => {
    stdin.write(key);
    return expectFrame(pattern);
  };
}

test("cancel restores the typed prompt and retry requires a new decision", async t => {
  const press = await terminal(t);
  await press("Keep this draft", /❯ Keep this draft/);
  await press("\r", /Apply this change\?/);
  const cancelled = await press("\x1b", /Tool did not start\.[\s\S]*❯ Keep this draft\s*─/);
  assert.doesNotMatch(cancelled, /Updated src/);
  await press("\r", /Apply this change\?/);
  const declined = await press("2", /without applying the edit\./);
  assert.match(declined, /Permission denied/);
  assert.doesNotMatch(declined, /Updated src/);
});

test("offline approval applies one edit and Ctrl+O shows the changed line", async t => {
  const press = await terminal(t);
  const review = await press("\r", /Apply this change\?/);
  assert.match(review, /- +return Math\.floor/);
  assert.match(review, /\+ +return Math\.round/);
  const done = await press("\r", /1,500 ms\.[\s\S]*build mode/);
  assert.equal(done.match(/replace_lines Updated/g)?.length, 1);
  assert.equal(done.match(/read_file src/g)?.length, 2);
  await press("\x0f", /2 \| +return Math\.round\(seconds \* 1000\);/);
});

test("plan mode in a narrow terminal finishes without a review or a write", async t => {
  const press = await terminal(t, 56);
  await press("\x1b[Z", /plan mode/);
  const done = await press("\r", /drops the fraction[\s\S]*plan mode/);
  assert.doesNotMatch(done, /replace_lines|Apply this change/);
});

const down = "\x1b[B", enter = "\r", esc = "\x1b";

test("Issues cycles with Build and Plan and leaves a draft alone", async t => {
  const press = await terminal(t, 55);
  await press("draft for Build", /draft for Build/);
  await press("\x1b[Z", /plan mode/);
  await press("\x1b[Z", /\[Issues\]/);
  await press(down, /❯ Paste a GitHub issue URL/);
  await press(enter, /Enter validate/);
  await press("https://github.com/test/repo/pull/7", /repo\/pull\/7/);
  await press(enter, /Expected https/);
  await press("\x1b[Z", /draft for Build[\s\S]*build mode/);
  await press(esc, /Fix the 1.5 s/);
  await press("/issues", /❯ \/issues/);
  await press(enter, /Find a TypeScript issue/);
  await press("https://github.com/test/repo/issues/7", /Enter validate/);
  await press(enter, /Metadata inspection only/);
  await press("p", /Paid inference ON/);
  await press("g", /One live PR/);
  await press(esc, /Enter validate/);
  await press(esc, /Find a TypeScript issue/);
  await press("/mode", /\/mode/);
  await press(enter, /build mode/);
});

test("Issues is reachable from provider setup without credentials", async t => {
  const press = await terminal(t, 80, {});
  await press("i", /\[Issues\]/);
  await press("\x1b[A", /❯ Run a benchmark/);
  await press(enter, /Offline demo · The goal that counted twice/);
  await press(enter, /Offline replay · simulated PR/);
  await press("\x1b[Z", /Choose a provider/);
});

test("first run masks typed keys, handles rejection, and connects with the chosen model", async t => {
  const calls = [];
  const oldKey = process.env.GROQ_API_KEY;
  const press = await terminal(t, 76, { fetch: async (url, init) => {
    calls.push([String(url), new Headers(init.headers).get("authorization")]);
    if (calls.length === 1) return new Response(null, { status: 401 });
    if (calls.length === 4) return Response.json({ data: [{ id: "chat" }] });
    if (calls.length === 2) return Response.json({ data: [{ id: "ab" }, { id: "xy" }] });
    const chunk = { id: "response", model: "xy", created: 1, object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: "session answer" }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  }});
  assert.equal(calls.length, 0);
  await press(enter, /Groq API key/);
  await press("fake-secret-old", /••••/);
  await press(enter, /Key rejected/);
  await press("\x1b[200~fake-secret-valid\x1b[201~", /••••/);
  await press(enter, /Choose a chat model/);
  await press("xy", /› xy\s*\n\s*\+ Enter/);
  await press(enter, /build mode .*groq \/ xy/);
  await press("hello", /❯ hello/);
  await press(enter, /session answer/);
  assert.deepEqual(calls, [
    ["https://api.groq.com/openai/v1/models", "Bearer fake-secret-old"],
    ["https://api.groq.com/openai/v1/models", "Bearer fake-secret-valid"],
    ["https://api.groq.com/openai/v1/chat/completions", "Bearer fake-secret-valid"],
  ]);
  assert.equal(process.env.GROQ_API_KEY, oldKey);
  await press("/model", /Choose a provider and model/);
  await press(enter, /Choose a provider\s*\n.*fresh conversation/);
  await press(down, /› OpenAI/);
  await press(enter, /OpenAI API key/);
  await press(esc, /Choose a provider/);
  await press(esc, /build mode .*groq \/ xy/);
  assert.equal(calls.length, 3);
  await press("/context", /See usage/);
  await press(enter, /Retained exchanges 1\/4/);
  await press(esc, /build mode .*groq \/ xy/);
  await press("/model", /Choose a provider and model/);
  await press(enter, /fresh conversation/);
  await press(down, /› OpenAI/);
  await press(enter, /OpenAI API key/);
  await press("fake-secret-openai", /••••/);
  await press(enter, /› chat/);
  await press(enter, /build mode .*openai \/ chat/);
  await press("/context", /See usage/);
  await press(enter, /No usage reported[\s\S]*Retained exchanges 0\/4/);
  assert.deepEqual(calls[3], ["https://api.openai.com/v1/models", "Bearer fake-secret-openai"]);
});

test("Ollama is contacted only after selection and skips remote models", async t => {
  const calls = [];
  const press = await terminal(t, 72, { fetch: async url => {
    calls.push(String(url));
    return Response.json({ models: [{ name: "installed:4b" }, { name: "remote:cloud" }] });
  }});
  await press(down, /› OpenAI/);
  await press(down, /› OpenRouter/);
  await press(down, /› Ollama/);
  assert.equal(calls.length, 0);
  const menu = await press(enter, /› installed:4b/);
  assert.doesNotMatch(menu, /remote:cloud/);
  await press(enter, /build mode .*ollama \/ installed:4b/);
  assert.deepEqual(calls, ["http://127.0.0.1:11434/api/tags"]);
});

test("a stopped Ollama needs explicit start approval and an empty library needs separate pull approval", async t => {
  const actions = [];
  const press = await terminal(t, 80, { first: /Start a local server/, local: {
    installedModels: async () => {
      if (actions.includes("pull")) return ["test:1b"];
      throw new Error("stopped");
    },
    findOllama: async () => "/usr/bin/ollama",
    startOllama: async () => { actions.push("start"); return { models: [], stop() {} }; },
    pullModel: async model => { assert.equal(model, "test:1b"); actions.push("pull"); },
  }});
  assert.deepEqual(actions, []);
  await press(down, /› Start Ollama/);
  await press(enter, /No local models installed/);
  await press("test:1b", /› test:1b/);
  await press(enter, /› Cancel/);
  await press(enter, /Which model/);
  assert.deepEqual(actions, ["start"]);
  await press("test:1b", /› test:1b/);
  await press(enter, /› Cancel/);
  await press(down, /› Download test:1b/);
  await press(enter, /› test:1b/);
  assert.deepEqual(actions, ["start", "pull"]);
});

test("missing Ollama offers an installer page without opening it automatically", async t => {
  let opened = 0;
  const press = await terminal(t, 80, { first: /Ollama was not found/, local: {
    installedModels: async () => { throw new Error("missing"); },
    findOllama: async () => undefined, openInstaller: async () => { opened++; },
  }});
  assert.equal(opened, 0);
  await press(down, /› Open official/);
  await press(enter, /Finish installing/);
  assert.equal(opened, 1);
});

test("Esc aborts a pending transfer and returns to provider selection", async t => {
  let aborted = false;
  const press = await terminal(t, 80, { first: /No local models/, local: {
    installedModels: async () => [],
    pullModel: async (model, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); });
    }),
  }});
  await press(enter, /› Cancel/);
  await press(down, /› Download/);
  await press(enter, /Downloading/);
  await press(esc, /Choose a provider/);
  assert.equal(aborted, true);
});
