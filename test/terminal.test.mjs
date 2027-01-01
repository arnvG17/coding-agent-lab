import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { createElement } from "react";
import { profiles } from "../dist/providers/profiles.js";
import { App } from "../dist/tui/app.js";

// Give Ink keyboard input and capture whole frames, without a real terminal or API key.
async function terminal(t, columns = 80) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, ref() {}, unref() {}, setRawMode() {},
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 25 });
  let frame = "";
  stdout.on("data", chunk => {
    const text = stripVTControlCharacters(chunk.toString());
    if (text) frame = text;
  });

  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline only"); });
  const options = profiles({});
  const app = render(createElement(App, { initial: options[0], profiles: options }), {
    stdin, stdout, interactive: true, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  t.after(() => {
    app.unmount();
    app.cleanup();
    assert.equal(network.mock.callCount(), 0);
  });

  async function expectFrame(pattern) {
    const deadline = Date.now() + 4000;
    while (!pattern.test(frame) && Date.now() < deadline) await wait(10);
    assert.match(frame, pattern);
    return frame;
  }

  await expectFrame(/ask mode · offline demo/);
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
  const done = await press("\r", /1,500 ms\.[\s\S]*ask mode/);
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
