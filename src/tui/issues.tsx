import { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import { availableCredit, dollars, pricing } from "../budget/ledger.js";
import { parseIssue } from "../github/issues.js";
import { cases, demo } from "../issues/fixtures.js";
import { historical } from "../issues/historical.js";
import { runIssue, type Target } from "../issues/run.js";
import { issueKey, keyFor, type Profile } from "../providers/profiles.js";
import { plain } from "../terminal.js";
import { lilac, orange } from "./views.js";

type Screen = "menu" | "url" | "cases" | "review" | "working" | "result";
const menu = ["Find a TypeScript issue on Good First Issue", "Paste a GitHub issue URL", "Run a benchmark"];
const fixtures = [demo, ...cases, historical];

export function Issues({ profile, onExit }: { profile: Profile; onExit: () => void }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [screen, setScreen] = useState<Screen>("menu");
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState("");
  const [notice, setNotice] = useState("");
  const [target, setTarget] = useState<Target>({ kind: "discover" });
  const [paid, setPaid] = useState(false);
  const [docker, setDocker] = useState(false);
  const [publish, setPublish] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [detail, setDetail] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [credit, setCredit] = useState(availableCredit);
  const [command, setCommand] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof runIssue>>>();
  const controller = useRef<AbortController | undefined>(undefined);
  const current = target.kind === "benchmark" ? fixtures.find(item => item.id === target.id) : undefined;
  const title = target.kind === "solve" ? target.url : current?.title ?? "Good First Issue · TypeScript";
  const options = screen === "menu" ? menu : screen === "cases" ?
    fixtures.map(item => item === demo ? "Offline demo · The goal that counted twice" : item.title) : [];
  const short = columns < 65;
  useEffect(() => () => controller.current?.abort(), []);

  function show(next: Screen) {
    setIndex(0);
    setNotice("");
    setCommand("");
    setScreen(next);
  }

  function review(next: Target) {
    setDocker(false);
    setTarget(next);
    setPaid(false);
    setPublish(false);
    setCredit(availableCredit());
    show("review");
  }

  async function start() {
    if (controller.current) return;
    const key = paid ? (profile.provider === "openai" ? keyFor(profile) : undefined) || issueKey() : undefined;
    if (paid && !key) return setNotice("Set OPENAI_API_KEY or connect OpenAI in /model.");
    if (publish && !process.env.GITHUB_TOKEN) return setNotice("Set GITHUB_TOKEN before publishing.");
    const live = new AbortController();
    controller.current = live;
    setLines([]);
    setElapsed(0);
    setDetail(false);
    setResult(undefined);
    show("working");
    const timer = setInterval(() => setElapsed(value => value + 1), 1000);
    try {
      const report = await runIssue({ target, paid, publish, key, backend: docker ? "docker" : "local", token: process.env.GITHUB_TOKEN,
        signal: live.signal, progress: line => setLines(old => [...old.slice(-59), line]) });
      setResult(report);
      show("result");
    } catch {
      show("result");
      setNotice("Unable to save or verify the run. Check the local report directory.");
    } finally {
      clearInterval(timer);
      controller.current = undefined;
      setPaid(false);
      setPublish(false);
      setCredit(availableCredit());
    }
  }

  function type(value: string) {
    if (screen !== "url" && screen !== "menu") return;
    const text = plain(value).replace(/[\r\n\t]/g, "");
    if (screen === "menu" && (text.startsWith("/") || command)) {
      setCommand(old => (old + text).slice(0, 32));
      return;
    }
    if (screen === "menu" && !/^h/i.test(text)) return;
    setUrl(old => ((screen === "menu" ? "" : old) + text).slice(0, 1024));
    show("url");
  }

  usePaste(type);
  useInput((input, key) => {
    const quit = key.ctrl && input === "c";
    if (key.ctrl && input === "o") return setDetail(value => !value);
    if (controller.current) {
      if (key.escape || quit) controller.current.abort();
      return;
    }
    if (quit) return exit();
    if (key.tab && key.shift) return onExit();
    if (key.escape) {
      if (command) return setCommand("");
      if (screen === "menu") return onExit();
      if (screen === "review") {
        setPaid(false);
        setPublish(false);
        if (target.kind !== "discover") return show(current ? "cases" : "url");
      }
      return show("menu");
    }
    if (key.ctrl || key.meta) return;
    if (options.length && (key.downArrow || key.upArrow)) {
      return setIndex(i => (i + (key.downArrow ? 1 : -1) + options.length) % options.length);
    }
    if (key.delete || key.backspace) {
      if (command) setCommand(value => value.slice(0, -1));
      else if (screen === "url") setUrl(value => value.slice(0, -1));
      return;
    }
    if (key.return) {
      if (command) {
        if (command === "/mode") return onExit();
        if (command === "/quit") return exit();
        if (command === "/issues") return show("menu");
        return setNotice("Use /mode, /issues or /quit.");
      }
      if (screen === "menu") {
        if (!index) return review({ kind: "discover" });
        return show(index === 1 ? "url" : "cases");
      }
      if (screen === "url") {
        try { review({ kind: "solve", url: parseIssue(url).url }); }
        catch { setNotice("Expected https://github.com/OWNER/REPO/issues/123"); }
      } else if (screen === "cases") review({ kind: "benchmark", id: fixtures[index]!.id });
      else if (screen === "review") void start();
      else if (screen === "result") show("menu");
      return;
    }
    if (screen === "review") {
      if (input === "p" && current !== demo) { setPaid(!paid); setPublish(false); setNotice(""); }
      if (input === "g" && paid && !current) { setPublish(!publish); setNotice(""); }
      if (input === "d" && paid) setDocker(value => !value);
    } else if (input) type(input);
  });

  return <Box flexDirection="column" marginY={1}>
    <Text bold>Build   Plan   <Text color={orange}>[Issues]</Text>
      {screen !== "working" && <Text dimColor>   Shift+Tab mode</Text>}
    </Text>
    {options.length > 0 && <Box flexDirection="column" marginTop={1}>
      {options.map((option, i) => <Text key={option} color={index === i ? lilac : undefined}>
        {index === i ? "❯ " : "  "}{option}
      </Text>)}
      <Text dimColor>↑↓ select · Enter open · Esc back</Text>
      {command && <Text>{command}</Text>}
    </Box>}
    {screen === "url" && <>
      <Text>GitHub issue URL</Text>
      <Text>❯ {url}<Text inverse> </Text></Text>
      <Text dimColor>Enter validate · Esc back</Text>
    </>}
    {screen === "review" && <>
      <Text bold>{title}</Text>
      <Text>{paid ? pricing.model : current === historical ? "Inspect frozen source · GitHub read only" :
        current ? "Offline replay · simulated PR" : "Metadata inspection only"}</Text>
      <Text>{publish ? "One live PR to the selected upstream" : "Publishing off"} · {credit} test allowance left</Text>
      {current !== demo && <Text color={paid ? orange : undefined}>p  Paid inference {paid ? "ON" : "off"}
        {paid && !current ? "   g  Publish " + (publish ? "ON" : "off") : ""}</Text>}
      {paid && <Text>d  Checks · {docker ? "Docker" : "Local (Deno)"} · Low reasoning</Text>}
      <Text dimColor>Enter start · Esc back</Text>
    </>}
    {(screen === "working" || screen === "result") && <>
      <Text bold>{title} · {elapsed}s</Text>
      {lines.slice(detail ? -Math.max(3, rows - 12) : -4).map((line, i) =>
        <Text key={i} wrap="truncate-end">{plain(line)}</Text>)}
      {result && <>
        <Text bold color={["replayed","verified","solved"].includes(result.status) ? "green" : orange}>
          {result.status} · {plain(result.reason)}
        </Text>
        {result.pr && <Text>{plain(result.pr.url)}</Text>}
        <Text>{dollars(result.usage.spent)} spent · {dollars(result.usage.held)} held</Text>
        <Text dimColor>Report · {plain(result.file)}</Text>
      </>}
      <Text dimColor>Ctrl+O details · {screen === "working" ? "Esc cancel" : "Enter return"}</Text>
    </>}
    {notice && <Text color="yellow">{notice}</Text>}
    {screen !== "result" && <Text dimColor>{paid ? "Paid" : "Free"} · {publish ? "Live PR" : "Publishing off"} · $0.25 {short ? "cap" : "run limit"}</Text>}
  </Box>;
}
