import { useState } from "react";
import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import type { Profile } from "../providers/profiles.js";
import { plain, usageLabel } from "../terminal.js";
import { useSession, type Turn } from "./use-session.js";
import { commands, lilac, orange, Picker, ResultLine, ReviewPanel, Welcome } from "./views.js";

const example = "Fix the 1.5 s clip export bug";

function Transcript({ turn, expanded = false, streaming = false }: {
  turn: Turn; expanded?: boolean; streaming?: boolean;
}) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text backgroundColor="#343434"> ❯ {plain(turn.prompt)} </Text>
      {turn.results.map(result => <ResultLine key={result.callId} result={result} expanded={expanded} />)}
      {turn.answer && <Text color={!streaming && turn.failed ? "yellow" : undefined}>● {plain(turn.answer)}</Text>}
    </Box>
  );
}

export function App({ profiles, initial }: { profiles: Profile[]; initial: Profile }) {
  const { exit } = useApp();
  const { columns } = useWindowSize();
  const session = useSession(initial);
  const { profile, active, decision, turns, readOnly } = session;
  const demo = profile.provider === "replay";
  const [draft, setDraft] = useState("");
  const [cursor, setCursor] = useState(0);
  const [panel, setPanel] = useState<"model" | "context" | "help" | "tools">();
  const [selected, setSelected] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [allow, setAllow] = useState(false);
  const [notice, setNotice] = useState("");
  const letters = Array.from(draft);
  const matches = draft.startsWith("/") ? commands
    .filter(([name]) => name.startsWith(draft))
    .sort(([a], [b]) => Number(b === draft) - Number(a === draft)) : [];

  function change(text: string, position = Array.from(text).length) {
    setDraft(text);
    setCursor(position);
    setSelected(0);
    setNotice("");
  }

  function insert(input: string) {
    const text = plain(input);
    const next = [...letters.slice(0, cursor), text, ...letters.slice(cursor)].join("");
    change(next, cursor + Array.from(text).length);
  }

  function command(name: string) {
    change("");
    switch (name) {
      case "/model": setSelected(profiles.indexOf(profile)); setPanel("model"); break;
      case "/mode": session.setReadOnly(!readOnly); break;
      case "/context": setPanel("context"); break;
      case "/tools": setPanel("tools"); break;
      case "/help": setPanel("help"); break;
      case "/new": session.startFresh(profile); setNotice("Context cleared. Scrollback stays local."); break;
      case "/quit": exit(); break;
      default: setNotice("Unknown command. Type / for a list.");
    }
  }

  usePaste(text => { if (!active && !panel) insert(text); });
  useInput((input, key) => {
    if (key.ctrl && input === "c") return active ? session.cancel() : exit();
    if (key.escape) {
      if (active) session.cancel();
      else if (panel) { setPanel(undefined); setSelected(0); }
      else change("");
      setAllow(false);
      return;
    }
    if (key.ctrl && input === "o") {
      if (active) setExpanded(!expanded);
      else { setSelected(0); setPanel(panel === "tools" ? undefined : "tools"); }
      return;
    }
    if (decision) {
      if (key.upArrow || key.downArrow) setAllow(!allow);
      if (key.return || ["1", "2", "y", "n"].includes(input)) {
        decision.resolve(key.return ? allow : input === "1" || input === "y");
        setAllow(false);
      }
      return;
    }
    if (active) return;
    const count = panel === "model" ? profiles.length : matches.length;
    if (count && (key.upArrow || key.downArrow)) {
      setSelected((selected + (key.downArrow ? 1 : count - 1)) % count);
      return;
    }
    if (panel) {
      if (panel === "model" && key.return) {
        const next = profiles[selected];
        if (!next || next.missing.length) return;
        if (profile !== next) session.startFresh(next);
        setNotice("Using " + next.provider + " · " + next.model);
      } else if (!key.return) return;
      setPanel(undefined);
      setSelected(0);
      return;
    }
    if (key.tab && key.shift) return session.setReadOnly(!readOnly);
    if (key.ctrl || key.meta || key.tab) return;
    if (key.return) {
      if (key.shift) return insert("\n");
      if (draft.startsWith("/")) return command(matches[selected]?.[0] ?? draft.trim());
      const prompt = draft.trim() || (demo ? example : "");
      if (!prompt) return;
      setNotice("");
      setAllow(demo);
      setExpanded(false);
      // The composer is hidden while running. Keep the draft and cursor on interruption.
      void session.submit(prompt).then(answered => {
        if (answered) change("");
      });
    } else if (key.upArrow) change(turns.at(-1)?.prompt ?? draft);
    else if (key.downArrow) change("");
    else if (key.home) setCursor(0);
    else if (key.end) setCursor(letters.length);
    else if (key.leftArrow) setCursor(Math.max(0, cursor - 1));
    else if (key.rightArrow) setCursor(Math.min(letters.length, cursor + 1));
    else if (key.backspace || key.delete) {
      const index = key.backspace ? cursor - 1 : cursor;
      if (index >= 0) { letters.splice(index, 1); change(letters.join(""), index); }
    } else if (input) insert(input);
  });

  const rule = "─".repeat(Math.max(1, columns - 1));
  const latest = turns.at(-1);
  const placeholder = demo ? example : "Ask a question or attach @path";
  return (
    <>
      <Static items={[null, ...turns]}>{(turn, i) => turn
        ? <Transcript key={i} turn={turn} />
        : <Welcome key={i} width={columns} profile={initial} />}</Static>
      {active && <Transcript turn={active} streaming expanded={expanded} />}
      {decision ? <ReviewPanel edit={decision.edit} allow={allow} demo={demo} />
        : active ? <Text color={orange}>✻ Working…  <Text dimColor>esc to interrupt</Text></Text>
        : panel === "model" ? <Picker profiles={profiles} selected={selected} />
        : panel ? (
          <Box flexDirection="column">
            {panel === "context" && <>
              <Text bold>Current session · {plain(profile.provider)}</Text>
              <Text>{demo ? "Replay uses no model tokens." : usageLabel(session.usage)}</Text>
              <Text>Retained exchanges {session.previous.length}/4 · 6,000 characters maximum</Text>
              <Text>Tool results per request ≤ 16,000 characters · 12 model calls per task</Text>
            </>}
            {panel === "help" && <>
              {commands.map(([name, description]) => <Text key={name}>{name.padEnd(12)}{description}</Text>)}
              <Text>Shift+Tab mode · Ctrl+O tools · Esc cancel · Ctrl+C quit</Text>
              <Text>Attach @file or @"path with spaces" for this request only.</Text>
            </>}
            {panel === "tools" && (latest?.results.length
              ? latest.results.map(result => <ResultLine key={result.callId} result={result} expanded />)
              : <Text>No tool results in the last turn.</Text>)}
            <Text dimColor>Esc back</Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            {notice && <Text color={orange}>{plain(notice)}</Text>}
            <Text dimColor>{rule}</Text>
            <Text bold>❯ {letters.slice(0, cursor).join("")}
              <Text inverse>{letters[cursor] ?? " "}</Text>
              {draft ? letters.slice(cursor + 1).join("") : <Text dimColor>{placeholder}</Text>}
            </Text>
            <Text dimColor>{rule}</Text>
            {matches.map(([name, description], i) =>
              <Text key={name} color={i === selected ? lilac : undefined}>
                {i === selected ? "❯ " : "  "}{name.padEnd(12)}{description}
              </Text>)}
            <Text dimColor>{readOnly ? "plan" : "ask"} mode · {demo ? "offline demo" : plain(profile.provider + " / " + profile.model)}
              {columns >= 70 ? " · / commands · shift+tab mode" : ""}
            </Text>
          </Box>
        )}
    </>
  );
}
