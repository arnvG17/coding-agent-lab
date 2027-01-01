# Coding Agent Lab

A terminal coding assistant for Windows, macOS and Linux. Ask about a project, review changes line by line, and decide which commands can run. Connect to Groq, OpenAI, OpenRouter or a local Ollama model.

[Quick start](#quick-start) · [Permissions](#build-and-plan-permissions) · [GitHub issues](#issues-mode) · [Contributing](https://github.com/arnvG17/coding-agent-lab/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/arnvG17/coding-agent-lab/blob/main/LICENSE)

## Quick start

Install [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/) **22.19.0 or newer** with npm. Clone this repository and start the CLI from the checkout.

```sh
git clone https://github.com/arnvG17/coding-agent-lab.git
cd coding-agent-lab
npm ci --ignore-scripts
npm start
```

To try the scripted demo from the checkout, run

```sh
npm start -- --provider replay --print "demo"
```

Once dependencies are installed, the demo runs offline without credentials. For an interactive tour, run `npm start -- --provider replay` and press Enter. Edits in that tour stay in memory.

To use `coding-agent` from another project folder, run `npm link` in this checkout after building with `npm run build`. Then open the project folder in your terminal and run `coding-agent` there. The CLI uses your current directory as its workspace.

**Start safely.** Use a normal user account in a dedicated project folder. Choose Plan mode with Shift+Tab for read-only tasks. Cloud providers receive prompts and approved tool results. An approved command can execute arbitrary code as your user. Read the [security policy](https://github.com/arnvG17/coding-agent-lab/blob/main/SECURITY.md) before working with untrusted projects.

### Choose a provider

Use the arrow keys and Enter. Press Esc to go back. The agent waits for your choice before contacting a provider.

| Provider | What you need |
| --- | --- |
| Groq | A [Groq API key](https://console.groq.com/keys) |
| OpenAI | An [OpenAI API key](https://platform.openai.com/api-keys) |
| OpenRouter | An [OpenRouter API key](https://openrouter.ai/settings/keys) |
| Ollama | A local Ollama installation and a model. The setup screen helps you find both. |

**Cloud** — Paste your key into the hidden field and press Enter. Type to filter the model list, then press Enter to select a model. Choose a chat model that supports tool calls. Some provider catalogs also include models that cannot run tools. Use Ctrl+K to change the key or choose manual entry if your account cannot list models.

Keys entered here stay in memory until you close the program. Never paste a key into the chat prompt or commit it to Git. Your provider may charge for model requests.

**Ollama** — Selecting Ollama checks the local server at `127.0.0.1:11434`.

- If it is running, choose an installed local model.
- If the executable is available but the server is stopped, choose whether to start it for this session.
- If Ollama is missing, you can open the [official download page](https://ollama.com/download), complete installation, then select **Check again**.
- If there are no local models or you want another, pick a suggestion or type a [model tag](https://ollama.com/library). Review the name and explicitly select **Download**. Downloads can use several GB. Esc cancels the request. When the list refreshes, select the installed model.

The agent never switches providers automatically. A server started by the agent is stopped on normal exit. A server you started independently stays running.

### Work in your own repository

The current directory is the workspace. After choosing a model, try a task in your own words.

- “Explore this repository and explain where requests enter the application.”
- “Read @src/config.ts and suggest how to simplify it.”
- “Add validation to our existing form and run the relevant tests.”
- “Start a small Go project in a new directory. Show me how to run it.”

## Controls

| Control | Action |
| --- | --- |
| `/model` | Choose a new provider or model. Connecting starts a fresh conversation. Esc backs out. |
| `/mode` or Shift+Tab | Cycle Build → Plan → Issues → Build. |
| `/issues` | Open Issues directly. |
| `/context` | See recent context and reported token usage. |
| `/tools` or Ctrl+O | Inspect tool results. |
| `/new` | Clear model context and token counts. Terminal scrollback stays visible. |
| `/help` | Show available commands. |
| Esc | Cancel the current request or close a menu. Completed writes remain on disk. |
| `/quit` or Ctrl+C while idle | Exit the session. |

## Issues mode

Press **I** at the provider picker or run `npm start -- issues` from the checkout. Choose **Run a benchmark → Offline demo → Enter** to watch a scoreboard count the winning goal twice. The first correction works until two matches reuse the same event ID. The agent repairs the same simulated PR and checks both matches. This runs real local assertions against a scripted solution and uses no API key.

You can also paste a public GitHub issue URL or choose **Find a TypeScript issue**. Discovery reads [Good First Issue](https://goodfirstissue.dev/language/typescript) and checks current GitHub issues, claims and contribution guidance. A supplied URL stays on that issue. In discovery the solver can try up to three candidates before publication.

The review screen opens with paid inference and publishing off. **P** toggles paid work for one run. **G** toggles live publication for a paid GitHub run. **Enter** starts with the displayed options. **Ctrl+O** shows more detail. **Esc** cancels. A full run targets one PR with passing CI. Missing checks, approval gates and stale revisions cannot produce a passing result.

### Command line

These examples use offline replay or public reads. Replace the example URL with a public issue.

```sh
npm start -- issue benchmark
npm start -- issue benchmark --case midnight
npm start -- issue benchmark --case assert-message
npm start -- issue solve https://github.com/OWNER/REPO/issues/123
npm start -- issue discover
npm start -- issue stats
```

- **Built-in cases.** `scoreboard` is the demo. `midnight`, `mentions`, `queue`, `overtime` and `tickets` exercise bug fixes, features, refactoring, tests and documentation. Without payment they replay known changes. Add `--paid` to a fixed case to give the model only starting files and the requirement. The independent checks run separately.
- **Historical case.** `assert-message` loads [ts-extras #75](https://github.com/sindresorhus/ts-extras/issues/75) at [the pre-fix revision](https://github.com/sindresorhus/ts-extras/tree/f47b09f2d3345499b75e6a15c498ac401ca61109). It uses a subset of the package, its license and runtime assertions. Imports are adjusted to run TypeScript directly. The default inspects the frozen case.
- **Paid solving.** `--paid` uses `OPENAI_API_KEY` or the current OpenAI session key. The solver uses a pinned GPT-5.4 mini snapshot regardless of the ordinary chat profile. A paid local run returns a patch. `--publish` additionally enables GitHub writes for one PR and follow-up commits. Set `GITHUB_TOKEN` for publication, with access to create a fork, write its contents, submit a PR and read checks. The solver works on its own branch and leaves merging to maintainers.
- **Controlled publication.** For a fixed case, `--paid --publish` requires `GITHUB_BENCHMARK_ISSUE` to point to an open issue in a public test repository owned by the authenticated user. Prepare the matching starting files from [the fixtures](https://github.com/arnvG17/coding-agent-lab/blob/main/src/issues/fixtures.ts) and a CI workflow there first. The solver compares the files before submission. The scoreboard is always offline.
- **Results.** Each run saves `report.json` and any `change.patch` in `~/.coding-agent-lab/runs/<id>/`. Use `issue stats` to compare fixed and live outcomes. Scripted replays are separate from model scores. The process runs in the foreground.

### Issue spending and isolation

The issue solver limits paid calls to **$0.25 per run and $3 total** on this installation. It counts the complete request and reserves the uncached input and maximum output against a shared SQLite ledger before generation. Every candidate and repair uses the same run allowance. Limits also include 160,000 cumulative input tokens, 24,000 output tokens, 2,048 output per response, 45 minutes, 100 model calls and 300 tool calls. There are no automatic inference retries.

Uncertain charges keep their full reservation and lock further paid work. Inspect the provider usage and local ledger before resolving an interrupted request. The rate schedule in [ledger.ts](https://github.com/arnvG17/coding-agent-lab/blob/main/src/budget/ledger.ts) expires and must be reviewed against [OpenAI pricing](https://developers.openai.com/api/docs/models/gpt-5.4-mini). These limits use local estimates. Ordinary Build and Plan requests, other programs and other installations bill separately.

Paid work needs Git and a working Linux Docker engine. Project checks use a fresh unprivileged container with networking off, resource limits and no host checkout or keys. A separate networked installation receives package metadata and a lockfile with lifecycle scripts disabled. The first version targets single-package npm, pnpm and Yarn Classic projects with standard root checks. Unsupported setups are reported. Repository excerpts and diagnostic output used in paid calls go to OpenAI.

## Build and Plan permissions

**Build mode** lets the model request directory listings and file access. Approving a file read allows further reads of that file for the current task. Each edit, new file, new directory and command needs its own approval. Review the proposed contents or diff before accepting. New files are created exclusively. Edits require a matching recent read and a check for concurrent changes.

**Plan mode** only reads files you explicitly attach. Use `@path/to/file` or `@"folder with spaces/file.ts"`. Attachments work in both modes and expire after the task. You can attach up to eight files at a time.

**What leaves your machine** — A cloud model receives your prompt, recent conversation, and tool results including file contents you allow and command output. Review what you share. File tools reject hidden paths, common credential filenames, links and files over 256 KiB.

**Commands** — Review the working directory, command and timeout. Approved commands run with your user permissions and can access files and the network. The file tool restrictions do not sandbox an approved script. Only run code you trust.

| Toolchain | Supported commands |
| --- | --- |
| Node.js | `npm install`, `npm test`, `npm run NAME`, `node --test` |
| Python | `python -m pytest`, `python -m unittest` and their `python3` equivalents |
| Git | `git status --short`, `git diff --stat` |
| Go | `go test ./...`, `go build ./...` |
| Rust | `cargo test`, `cargo check`, `cargo build` |

The command runner uses no shell interpolation and limits execution to 180 seconds. npm uses `--ignore-scripts` to skip lifecycle hooks. Explicitly requested scripts still run. Projects that need install hooks may require a manual setup step.

## Optional configuration

Use the provider picker for interactive setup. For repeat use you can set environment variables outside the repository.

| Provider | Key variable | Model variable |
| --- | --- | --- |
| Groq | `GROQ_API_KEY` | `GROQ_MODEL` (defaults to `openai/gpt-oss-120b`) |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_MODEL` |
| OpenRouter | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` |
| Ollama | None | `OLLAMA_MODEL` |

Set `AGENT_PROVIDER` or pass `--provider groq`, `--provider openai`, `--provider openrouter` or `--provider ollama`. A fully configured cloud provider opens the chat directly. Interactive Ollama startup still checks installed models.

Windows users with an existing PowerShell DPAPI-encrypted key at `~/.coding-agent-lab/groq.dpapi` can opt in to reading it with `AGENT_USE_SAVED_GROQ_KEY=1`. This uses Windows PowerShell only when `GROQ_API_KEY` is unset. Interactive setup does not save keys to disk.

For a single read-only response, configure the provider in your environment first. This command never prompts for a key or installs anything.

```sh
npm start -- --provider groq --print "Explain @README.md"
```

## How it works

1. [Provider setup](https://github.com/arnvG17/coding-agent-lab/blob/main/src/tui/setup.tsx) connects to the selected service and chooses a model.
2. [The session](https://github.com/arnvG17/coding-agent-lab/blob/main/src/tui/use-session.ts) passes your request to [the agent loop](https://github.com/arnvG17/coding-agent-lab/blob/main/src/core/agent-loop.ts).
3. [The provider adapter](https://github.com/arnvG17/coding-agent-lab/blob/main/src/providers/sdk.ts) streams replies and tool requests. [Workspace tools](https://github.com/arnvG17/coding-agent-lab/blob/main/src/tools/project.ts) validate actions and ask for permission before running them.
4. The loop returns results to the model until it answers, you cancel, or a limit is reached.

Each task allows 12 model requests and 24 tool calls. The agent includes up to 16,000 characters of tool output per request and retains up to four completed exchanges within 6,000 characters. Start a new task to continue after a limit.

## Troubleshooting and removal

- **Command missing** — Run `npm start` from the checkout. If you used `npm link`, make sure npm's global commands directory is on your PATH. If PowerShell blocks script shims, run `npm.cmd start` or `coding-agent.cmd`.
- **Interactive mode needs a terminal** — Use a terminal with keyboard input, or provide a configured provider and `--print` in scripts.
- **Update or remove** — Run `git pull --ff-only` and `npm ci --ignore-scripts` in the checkout to update. If you linked the CLI, rebuild it with `npm run build` or remove the link with `npm uninstall --global coding-agent-lab`.

## Development

```sh
git clone https://github.com/arnvG17/coding-agent-lab.git
cd coding-agent-lab
npm ci --ignore-scripts
npm test
npm start -- --provider replay
```

Tests use simulated provider responses, temporary workspaces and terminal input. They require no API keys, model downloads or running Ollama server. See [CONTRIBUTING.md](https://github.com/arnvG17/coding-agent-lab/blob/main/CONTRIBUTING.md) for package verification and release instructions.
