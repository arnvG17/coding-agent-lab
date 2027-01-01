#!/usr/bin/env node
import { profiles } from "./providers/profiles.js";
import { plain } from "./terminal.js";
import { engines, version } from "./version.js";

const help = `Coding Agent Lab v${version}

  coding-agent [--provider groq|openai|openrouter|ollama|replay]
  coding-agent [--provider NAME] --print "Explain @src/cli.ts"
  coding-agent issues
  coding-agent issue discover [--paid] [--docker] [--publish]
  coding-agent issue solve URL [--paid] [--docker] [--publish]
  coding-agent issue benchmark [--case ID] [--paid] [--docker] [--publish]
  coding-agent issue stats
  coding-agent --help | --version

Run without arguments to choose a provider and model. Use /model to switch.
--print runs read-only. Try --provider replay --print "demo" offline.
--paid allows billed issue work. --publish allows live GitHub writes.`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--version", "-v"].includes(args[0]!)) return console.log(version);
  if (args.includes("--help") || args.includes("-h")) return console.log(help);
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! < 22 || (major === 22 && minor! < 19)) {
    console.error("Coding Agent Lab needs Node.js " + engines.node + ". Installed: " + process.version);
    process.exitCode = 1;
    return;
  }
  if (args[0] === "issue" || (args[0] === "issues" && args.length > 1)) {
    const { issueCommand } = await import("./issues/cli.js");
    return issueCommand(args.slice(1));
  }
  const issues = args[0] === "issues";
  if (issues) args.shift();
  let selected = process.env.AGENT_PROVIDER;
  if (args[0] === "--provider") {
    selected = args[1] ?? "";
    args.splice(0, 2);
  }
  const options = profiles();
  const initial = options.find(profile => profile.provider === selected);
  if (selected !== undefined && !initial) {
    console.error("Unknown provider.\n" + help);
    process.exitCode = 2;
    return;
  }

  if (args[0] === "--print" && args.slice(1).join(" ").trim()) {
    if (!initial || initial.missing.length) {
      console.error(initial ? "Set " + initial.missing.join(" and ") + " first." : "Choose --provider NAME or set AGENT_PROVIDER for --print.");
      process.exitCode = 2;
      return;
    }
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    if (initial.provider === "ollama") {
      const { installedModels } = await import("./providers/discovery.js");
      const models: string[] = await installedModels(controller.signal).catch(() => []);
      if (!models.includes(initial.model) && !models.includes(initial.model + ":latest")) {
        console.error("Start Ollama and set OLLAMA_MODEL to an installed local model.");
        process.exitCode = 1;
        return;
      }
    }
    const { runTask } = await import("./task.js");
    if (initial.provider === "replay") console.error("Offline replay · fixed example");
    const result = await runTask({
      profile: initial, prompt: args.slice(1).join(" "), previous: [],
      signal: controller.signal, readOnly: true, review: async () => false,
      onText() {}, onResult() {}, onUsage() {},
      onIssue(message) { console.error(message); },
    });
    if (result.reason === "answered") console.log(plain(result.message));
    else { console.error(plain(result.message)); process.exitCode = 1; }
    return;
  }

  if (args.length || !process.stdin.isTTY || !process.stdout.isTTY) {
    if (!args.length) console.error("Interactive mode needs a terminal. Use --print for scripts.");
    console.error(help);
    process.exitCode = 2;
    return;
  }
  const { render } = await import("ink");
  const { createElement } = await import("react");
  const { App } = await import("./tui/app.js");
  const terminal = render(createElement(App, { profiles: options, initial, issues }), {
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
