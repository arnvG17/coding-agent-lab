# Coding Agent Lab

A small TypeScript coding agent you can run in your terminal and understand by reading the source. Ask about a file, see which lines the agent reads, and review the exact change before it writes anything.

**Start with the offline demo.** It uses scripted replies and an in-memory file, so you can explore the real agent loop without an API key, a GPU, or a model download.

[Quick start](#quick-start) · [Use a live model](#use-a-live-model) · [Controls](#controls) · [How it works](#how-it-works) · [Troubleshooting](#troubleshooting)

## Quick start

Install [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/) **22.19 or newer** with npm. Run these commands in a terminal.

```sh
git clone https://github.com/arnvG17/coding-agent-lab.git
cd coding-agent-lab
npm ci
npm start -- --provider replay
```

### Fix a 1.5-second audio clip

Press **Enter** at the welcome screen. The demo reads a sample exporter that turns 1.5 seconds into just 1,000 milliseconds. It drops the fraction before it converts seconds to milliseconds.

![The offline terminal shows the line it read, a red and green one-line change, and the choice to accept or reject it.](docs/replay.png)

1. Press **1** to approve the edit once. The agent reads the sample back.
2. Press **Ctrl+O** to compare the two reads. The new line multiplies by 1,000 first, so `1.5 × 1000` gives **1,500 ms**.
3. Press **Esc** to close the details. Press **Shift+Tab**, then **Enter**. In **plan mode**, the agent explains the same bug without offering to edit.

Every replay starts fresh. Try declining with **2** or cancelling with **Esc**. Your files stay untouched. To ask your own questions, choose a live model below.

## Use a live model

Pick **one** provider. For file work, choose a model that supports tool calling, which lets it request a file read or propose an edit. Set the variables in the same terminal where you start the app.

| Provider | Model variable | API key variable | Start command |
| --- | --- | --- | --- |
| Ollama | `OLLAMA_MODEL` | None for local use | `npm start -- --provider ollama` |
| OpenAI | `OPENAI_MODEL` | `OPENAI_API_KEY` | `npm start -- --provider openai` |
| OpenRouter | `OPENROUTER_MODEL` | `OPENROUTER_API_KEY` | `npm start -- --provider openrouter` |
| Groq | `GROQ_MODEL` | `GROQ_API_KEY` | `npm start -- --provider groq` |

<details>
<summary><strong>Local example with Ollama</strong></summary>

Start Ollama on `localhost:11434`. Run `ollama list` and replace `your-model-tag` with the exact name of an installed model.

**PowerShell**

```powershell
$env:OLLAMA_MODEL = "your-model-tag"
npm start -- --provider ollama
```

**Bash or Zsh**

```sh
export OLLAMA_MODEL="your-model-tag"
npm start -- --provider ollama
```

</details>

<details>
<summary><strong>Cloud example with Groq</strong></summary>

Use a model ID available to your account. The prompts below keep the key out of your shell history. For OpenAI or OpenRouter, change both variable names and the provider flag using the table above.

**PowerShell**

```powershell
$env:GROQ_MODEL = Read-Host "Groq model ID"
$env:GROQ_API_KEY = [System.Net.NetworkCredential]::new("", (Read-Host "Groq API key" -AsSecureString)).Password
npm start -- --provider groq
Remove-Item Env:GROQ_API_KEY
```

**Bash**

```bash
read -rp "Groq model ID: " GROQ_MODEL
read -rsp "Groq API key: " GROQ_API_KEY
echo
export GROQ_MODEL GROQ_API_KEY
npm start -- --provider groq
unset GROQ_API_KEY
```

Cloud calls may incur charges. The selected provider can receive your prompt, file paths, excerpts returned by tools, and recent conversation. Keep credentials and sensitive content out of prompts and attachments.

</details>

### Ask about real code

In the running terminal, press **Shift+Tab** to enter plan mode. Paste this prompt and press **Enter**.

```text
Read @src/core/agent-loop.ts and explain what happens if I reject an edit
```

The `@` grants access to that file for this request. Check the `read_file` result with **Ctrl+O**. To request an edit, switch back to **ask mode** and attach the file again. Live edits default to **No**. Review the diff before pressing **1**.

To get a single read-only answer after building, run this from your shell with the configured provider.

```sh
node dist/cli.js --provider ollama --print "Explain @src/cli.ts"
```

## Controls

| Action | Key or command |
| --- | --- |
| Submit a prompt | **Enter** |
| Approve once or decline | **1** or **2** during review |
| Switch between read-only and reviewed edits | **Shift+Tab** or `/mode` |
| Inspect tool results | **Ctrl+O** or `/tools` |
| Cancel a task and keep the draft | **Esc** while working |
| Choose a provider | `/model` |
| See token usage and retained history | `/context` |
| Clear the model's conversation and usage counters | `/new` |
| Show shortcuts or exit | `/help` or `/quit` |

## How it works

One prompt can take several model calls. The model asks for an action, the program checks it, and the result becomes part of the next request. A reply with an answer and no tool calls finishes the task.

```mermaid
flowchart TD
    A[Submit a prompt] --> B[Ask the model]
    B --> C{Complete reply?}
    C -->|No| D[Stop without running partial calls]
    C -->|Yes| E{Tool calls?}
    E -->|None| F[Show the answer]
    E -->|One or more| G{Within limits?}
    G -->|No| J[Skip the batch and stop]
    G -->|Yes| H[Validate each call and ask before edits]
    H --> I[Record a result or refusal for each call]
    I --> B
```

**Where to start reading the source**

| Question | Open this file |
| --- | --- |
| What makes the agent ask again or stop? | [The loop](src/core/agent-loop.ts) |
| How can I trace a complete run without a model? | [Scripted replies and the sample file](src/providers/replay.ts) |
| How does the same loop work with different models? | [Task setup](src/task.ts) and [the AI SDK adapter](src/providers/sdk.ts) |
| What prevents an unapproved or stale edit? | [File tools](src/tools/files.ts) and [path checks](src/tools/workspace.ts) |
| How do typing, cancellation, and streaming work? | [The React and Ink interface](src/tui/app.tsx) and [session state](src/tui/use-session.ts) |

### What the agent can access

- Attach up to eight existing UTF-8 files per request, each at most 256 KiB. Use relative paths such as `@src/cli.ts` or `@"docs/my notes.md"`. The tools reject hidden paths, linked files, and several common credential filenames.
- The agent reads up to 80 lines at a time. Edits must match the latest read. The tool checks the file again before replacing it. Cancelling cannot undo a completed write.
- The only tools are `read_file` and `replace_lines`. The agent cannot run shell commands or tests. The demo verifies the edited text by reading it back.
- A task allows up to 12 model requests and 24 tool calls. Each request includes up to 16,000 characters of tool output. The session retains up to four completed exchanges within 6,000 characters. These limits do not set a spending cap.

## Run the tests

```sh
npm test
```

This builds the project and runs [the test suite](test). It exercises the loop, terminal input, and real edits in temporary folders. The provider tests use simulated responses. They do not verify your API key or model access.

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| Every question gets the audio example | You’re in replay. Use `/model` to select a configured provider. |
| A provider lists missing variables | Set them in your shell and restart. The CLI does not load `.env` automatically. |
| The file cannot be opened | Start in the project root. Use `@src/cli.ts` without a trailing period, or quote the path as `@"src/cli.ts"`. |
| A write reports an unknown outcome | Check the file and `git diff` before retrying. The agent stops to avoid repeating a write. |
| Windows skips the junction test | The test needs a directory link. Set `AGENT_TEST_JUNCTION` to an existing junction if the test cannot create one. |
