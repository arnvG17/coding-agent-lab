// One prompt can require several model requests. Only this loop decides to ask again.
// The caller supplies the provider, permissions and tools. No SDK is required here.

export type ToolCall = {
  id: string;
  name: string;
  input: unknown;
};

export type ModelReply = {
  text: string;
  calls: readonly ToolCall[]; // Empty when the model has a final answer.
};

type ToolResult = {
  role: "tool";
  callId: string;
  name: string;
  output: string;
  failed: boolean;
  truncated?: boolean; // Tell the model when some or all of this result was omitted.
};

export type Message =
  | { role: "user"; text: string }
  | ({ role: "assistant" } & ModelReply)
  | ToolResult;

export type AgentOptions = {
  // Return a complete turn. A provider can stream text to the UI while assembling it.
  // Reject interrupted, truncated or malformed responses instead of returning fragments.
  askModel: (history: readonly Message[], signal: AbortSignal) => Promise<ModelReply>;

  // Return a reason to reject unknown tools or invalid arguments.
  validate: (call: ToolCall) => string | undefined;
  approve: (call: ToolCall, signal: AbortSignal) => Promise<boolean>;

  // Return sanitized, bounded output. A failed test is a result, not an exception.
  // Throw if the outcome is uncertain, e.g. a connection dropped during a write.
  runTool: (call: ToolCall, signal: AbortSignal) => Promise<{ output: string; failed: boolean }>;
  onResult?: (result: Readonly<ToolResult>) => void;
  signal?: AbortSignal;
  maxTurns?: number;
  maxToolCalls?: number;
  maxToolChars?: number; // Combined tool output in each request. This is not a token count.
};

type StopReason = "answered" | "cancelled" | "limit" | "invalid-reply" | "error";
type ToolStep = { result: ToolResult; halt?: "cancelled" | "error" };

export async function runAgent(prompt: string, options: AgentOptions) {
  const { askModel, maxTurns = 12, maxToolCalls = 24, maxToolChars = 16_000 } = options;
  const signal = options.signal ?? new AbortController().signal;
  const history: Message[] = [{ role: "user", text: prompt }];
  const seenIds = new Set<string>();
  let turns = 0;

  for (const [name, value] of Object.entries({ maxTurns, maxToolCalls, maxToolChars })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive integer`);
    }
  }

  function stop(reason: StopReason, message: string) {
    return { reason, message, turns, history };
  }

  function record(result: ToolResult) {
    history.push(result);
    options.onResult?.(result);
  }

  while (true) {
    // 1. Ask once. Keep full results locally and send a smaller view to the model.
    if (signal.aborted) return stop("cancelled", "Stopped before the next request.");
    turns++;
    let reply: ModelReply;
    try {
      reply = await askModel(modelHistory(history, maxToolChars), signal);
    } catch {
      if (signal.aborted) return stop("cancelled", "Model request cancelled.");
      return stop("error", "Model request failed. Check the provider.");
    }
    if (signal.aborted) return stop("cancelled", "Discarded the interrupted reply.");

    // 2. A reply can contain both text and calls. Only text alone is a final answer.
    if (!isComplete(reply, seenIds)) {
      return stop("invalid-reply", "Expected text or complete calls with unique IDs.");
    }
    history.push({ role: "assistant", text: reply.text, calls: reply.calls });
    if (reply.calls.length === 0) return stop("answered", reply.text);

    // 3. Check both limits before starting a batch. Leave a turn to inspect results.
    if (turns === maxTurns || seenIds.size > maxToolCalls) {
      const reason = turns === maxTurns ? "Model request limit reached." : "Tool call limit reached.";
      for (const call of reply.calls) record(skipped(call, reason));
      return stop("limit", reason);
    }

    // 4. Run in order. An edit may depend on a previous read.
    let halt: "cancelled" | "error" | undefined;
    for (const call of reply.calls) {
      if (halt) {
        record(skipped(call, "Run stopped."));
        continue;
      }
      const step = await handleCall(call, options, signal);
      record(step.result);
      halt = step.halt;
    }

    if (halt || signal.aborted) {
      return stop(halt ?? "cancelled", "Stopped. Check the recorded tool results before resuming.");
    }
    // Loop back. The model now sees each call paired with its result.
  }
}

// A denial is feedback the model can use. An uncertain write must stop the run.
async function handleCall(call: ToolCall, options: AgentOptions, signal: AbortSignal): Promise<ToolStep> {
  let started = false;
  try {
    signal.throwIfAborted();
    const problem = options.validate(call);
    if (problem !== undefined) return { result: skipped(call, problem) };

    signal.throwIfAborted();
    const allowed = await options.approve(call, signal);
    signal.throwIfAborted();
    if (allowed !== true) return { result: skipped(call, "Permission denied.") };

    started = true;
    const { output, failed } = await options.runTool(call, signal);
    if (typeof output !== "string" || typeof failed !== "boolean") {
      throw new Error("Missing tool result.");
    }
    return { result: { role: "tool", callId: call.id, name: call.name, output, failed } };
  } catch {
    const halt = signal.aborted ? "cancelled" : "error";
    if (!started) return { result: skipped(call, "Tool did not start."), halt };
    const output = "Outcome unknown. Inspect before retrying.";
    return { result: { role: "tool", callId: call.id, name: call.name, output, failed: true }, halt };
  }
}

function skipped(call: ToolCall, reason: string): ToolResult {
  return { role: "tool", callId: call.id, name: call.name, failed: true, output: "Skipped. " + reason };
}

// Spend the result budget newest first. Keep the call IDs and error flags even
// when older text no longer fits. Never mutate the transcript returned to the user.
function modelHistory(history: readonly Message[], remaining: number): Message[] {
  const view = history.slice();
  for (let i = view.length - 1; i >= 0; i--) {
    const message = view[i];
    if (message?.role !== "tool") continue;
    const text = message.output;
    if (text.length <= remaining) {
      remaining -= text.length;
      continue;
    }

    // Keep the start of a log and its final diagnostic without splitting Unicode pairs.
    const marker = "\n...\n".slice(0, remaining);
    const room = remaining - marker.length;
    const head = Math.floor(room / 2);
    const tail = room - head;
    const start = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, "");
    const end = text.slice(text.length - tail).replace(/^[\uDC00-\uDFFF]/, "");
    view[i] = { ...message, output: start + marker + end, truncated: true };
    remaining = 0;
  }
  return view;
}

// Check the entire reply before any tool starts. Never execute a partial stream.
function isComplete(reply: ModelReply, seenIds: Set<string>): boolean {
  if (typeof reply?.text !== "string" || !Array.isArray(reply.calls)) return false;
  if (reply.calls.length === 0) return reply.text.trim().length > 0;

  for (const call of reply.calls) {
    if (typeof call?.id !== "string" || !call.id.trim() || seenIds.has(call.id)) return false;
    if (typeof call.name !== "string" || !call.name.trim() || call.input === undefined) return false;
    seenIds.add(call.id);
  }
  return true;
}
