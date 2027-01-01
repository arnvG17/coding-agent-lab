#!/usr/bin/env node
import { profiles } from "./providers/profiles.js";
import { plain } from "./terminal.js";

const help = `Coding Agent

  coding-agent [--provider replay|ollama|openai|openrouter|groq]
  coding-agent [--provider NAME] --print "Explain @src/cli.ts"

Replay is a fixed offline exercise. Live providers use the selected model
and key from your environment. --print always runs in read-only mode.
Type /help inside the terminal for commands.`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return console.log(help);
  let selected = process.env.AGENT_PROVIDER ?? "replay";
  if (args[0] === "--provider") {
    selected = args[1] ?? "";
    args.splice(0, 2);
  }
  const options = profiles();
  const initial = options.find(profile => profile.provider === selected);
  if (!initial || initial.missing.length) {
    console.error(initial ? `Set ${initial.missing.join(" and ")} first.` : help);
    process.exitCode = 2;
    return;
  }

  if (args[0] === "--print" && args.slice(1).join(" ").trim()) {
    const { runTask } = await import("./task.js");
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    if (initial.provider === "replay") console.error("Offline replay · fixed example");
    const result = await runTask({
      profile: initial, prompt: args.slice(1).join(" "), previous: [],
      signal: controller.signal, readOnly: true, review: async () => false,
      onText() {}, onResult() {}, onUsage() {},
      onIssue(message) { console.error(message); },
    });
    if (result.reason === "answered") console.log(plain(result.message));
    else { console.error(result.message); process.exitCode = 1; }
    return;
  }

  if (args.length || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(help);
    process.exitCode = 2;
    return;
  }
  const { render } = await import("ink");
  const { createElement } = await import("react");
  const { App } = await import("./tui/app.js");
  const terminal = render(createElement(App, { profiles: options, initial }), {
    exitOnCtrlC: false,
    incrementalRendering: true,
  });
  await terminal.waitUntilExit();
  // Ink has flushed the final frame. On Windows a pending console read can
  // otherwise keep Node waiting for another Enter after /quit or Ctrl+C.
  if (process.platform === "win32") process.exit(process.exitCode ?? 0);
}

main().catch(() => {
  console.error("Unable to start. Check the attached paths, model configuration and terminal.");
  process.exitCode = 1;
});
