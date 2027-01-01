import { useEffect, useRef, useState } from "react";
import type { Profile } from "../providers/profiles.js";
import type { Exchange, Usage } from "../providers/sdk.js";
import { remember, runTask, type Observation } from "../task.js";
import type { Edit, Review } from "../tools/files.js";

export type Turn = {
  prompt: string;
  results: readonly Observation[];
  answer: string;
  failed: boolean;
};

type Decision = { edit: Edit; resolve(allow: boolean): void };

// Rendering never starts a request. The only entry point is submit().
export function useSession(initial: Profile) {
  const [profile, setProfile] = useState(initial);
  const [readOnly, setReadOnly] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [active, setActive] = useState<Turn>();
  const [decision, setDecision] = useState<Decision>();
  const [usage, setUsage] = useState<Usage[]>([]);
  const [previous, setPrevious] = useState<Exchange[]>([]);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  function startFresh(next: Profile) {
    if (controller.current) return;
    setProfile(next);
    setPrevious([]);
    setUsage([]);
  }

  const review: Review = (edit, signal) => new Promise(resolve => {
    function finish(allow: boolean) {
      signal.removeEventListener("abort", cancel);
      setDecision(undefined);
      resolve(allow);
    }
    function cancel() { finish(false); }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    setDecision({ edit, resolve: finish });
  });

  async function submit(prompt: string): Promise<boolean> {
    if (controller.current) return false;
    const run = new AbortController();
    controller.current = run;
    const results: Observation[] = [];
    let answer = "";
    let failed = true;
    let issue = "";
    const snapshot = (): Turn => ({ prompt, results: results.slice(), answer, failed });
    setActive(snapshot());
    try {
      const result = await runTask({
        prompt, profile, previous, readOnly, review, signal: run.signal,
        onText(chunk) { answer += chunk; setActive(snapshot()); },
        onUsage(item) { setUsage(old => [...old, item]); },
        onIssue(message) { issue = message; },
        onResult(item) {
          results.push(item);
          answer = "";
          setActive(snapshot());
        },
      });
      failed = result.reason !== "answered";
      answer = result.reason === "error" && issue ? issue : result.message;
      if (!failed && profile.provider !== "replay") {
        setPrevious(remember(previous, { prompt, answer }));
      }
    } catch {
      answer = run.signal.aborted ? "Cancelled." : "Could not start. Check /model and attached file paths.";
    } finally {
      controller.current = null;
      const completed = snapshot();
      setActive(undefined);
      setTurns(old => [...old, completed]);
    }
    return !failed;
  }

  return {
    profile, readOnly, setReadOnly, turns, active, usage, previous, decision,
    startFresh, submit, cancel: () => controller.current?.abort(),
  };
}
