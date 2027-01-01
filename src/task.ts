import { runAgent, type AgentOptions } from "./core/agent-loop.js";
import type { Profile } from "./providers/profiles.js";
import { replay } from "./providers/replay.js";
import type { Exchange, ModelHooks } from "./providers/sdk.js";
import { fileTools } from "./tools/files.js";
import { realpath } from "node:fs/promises";
import { projectTools, type ProjectReview } from "./tools/project.js";
import { openWorkspace, references } from "./tools/workspace.js";

export type Observation = Parameters<NonNullable<AgentOptions["onResult"]>>[0];
export type Task = ModelHooks & {
  prompt: string;
  profile: Profile;
  previous: readonly Exchange[];
  readOnly: boolean;
  signal: AbortSignal;
  review: ProjectReview;
  onResult(result: Observation): void;
};

// Retain only recent, completed exchanges. File permissions and read snapshots
// always expire after one task, even when the chat stays open.
export function remember(previous: readonly Exchange[], exchange: Exchange): Exchange[] {
  const recent = [exchange, ...previous.slice().reverse()].slice(0, 4);
  let left = 6000;
  const kept: Exchange[] = [];
  for (const pair of recent) {
    left -= pair.prompt.length + pair.answer.length;
    if (left < 0) break;
    kept.unshift(pair);
  }
  return kept;
}

async function liveTask(task: Task) {
  const workspace = await openWorkspace(process.cwd(), references(task.prompt));
  const { liveModel } = await import("./providers/sdk.js");
  const askModel = liveModel(task.profile, workspace.paths, task.readOnly, task.previous, task);
  return { workspace, askModel };
}

export async function runTask(task: Task) {
  if (task.profile.missing.length) throw new Error("Profile is not configured.");
  const { workspace, askModel } = task.profile.provider === "replay"
    ? replay(task.readOnly, task.onText)
    : await liveTask(task);

  const tools = task.profile.provider === "replay"
    ? fileTools(workspace, task.review, task.readOnly)
    : projectTools(await realpath(process.cwd()), workspace, task.review, task.readOnly, task.onText);

  return runAgent(task.prompt, {
    askModel,
    ...tools,
    signal: task.signal,
    onResult: task.onResult,
  });
}
