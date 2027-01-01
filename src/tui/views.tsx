import { basename } from "node:path";
import { Box, Text } from "ink";
import type { Profile } from "../providers/profiles.js";
import type { Observation } from "../task.js";
import { plain } from "../terminal.js";
import type { Edit } from "../tools/files.js";

export const orange = "#e28d6d";
export const lilac = "#b6b2ff";
export const commands = [
  ["/model", "Choose a provider"],
  ["/context", "See usage and retained history"],
  ["/mode", "Switch plan and ask modes"],
  ["/tools", "Inspect the last tool results"],
  ["/new", "Forget the current conversation"],
  ["/help", "Show keyboard shortcuts"],
  ["/quit", "Close the terminal"],
] as const;

export function Welcome({ profile, width }: { profile: Profile; width: number }) {
  const demo = profile.provider === "replay";
  const project = plain(basename(process.cwd()));
  const label = plain(profile.model + " · " + profile.provider);
  if (width < 74) return (
    <Box marginBottom={1} flexDirection="column">
      <Text bold color={orange}>▟██▙  Coding Agent  v0.1.0</Text>
      <Text>{label}</Text>
      <Text dimColor>{demo ? "Offline demo · Memory only" : project}</Text>
    </Box>
  );

  return (
    <Box borderStyle="round" borderColor={orange} marginBottom={1} width={Math.min(width, 108)}>
      <Box width={32} flexDirection="column" alignItems="center" justifyContent="center">
        <Text bold>Welcome back!</Text>
        <Box flexDirection="column" alignItems="center" marginY={1}>
          <Text color={orange}>▄▄     ▄▄</Text>
          <Text color={orange}>▟█████████▙</Text>
          <Text color={orange}>██ ▀ █ ▀ ██</Text>
          <Text color={orange}>▀███▀███▀</Text>
        </Box>
        <Text wrap="truncate">{label}</Text>
        <Text dimColor wrap="truncate-middle">{project}</Text>
      </Box>
      <Box flexGrow={1} flexBasis={0} paddingX={2} flexDirection="column" borderStyle="single"
        borderColor={orange} borderRight={false} borderTop={false} borderBottom={false}>
        <Text bold color={orange}>Coding Agent <Text dimColor color="white">v0.1.0</Text></Text>
        <Text>{demo ? "Offline demo · Changes stay in memory" : "Only @files you attach are available."}</Text>
        <Box marginTop={1}><Text bold color={orange}>Getting started</Text></Box>
        <Text>{demo ? "Press Enter to fix the 1.5 s export bug." : "Try “Explain @src/cli.ts”"}</Text>
        <Text>Type / for commands or /model to switch.</Text>
        <Box marginTop={1}><Text dimColor>Ctrl+O details · Esc cancel</Text></Box>
      </Box>
    </Box>
  );
}

export function ResultLine({ result, expanded }: { result: Observation; expanded: boolean }) {
  const read = result.name === "read_file";
  const [first, ...lines] = plain(result.output).split("\n");
  const summary = read && !result.failed ? `${first} · ${lines.length} lines` : first;
  return (
    <Box flexDirection="column">
      <Text><Text color={result.failed ? "yellow" : "green"}>{result.failed ? "×" : "●"} </Text>
        <Text bold>{plain(result.name)}</Text> <Text dimColor>{summary}</Text>
      </Text>
      {expanded && lines.length > 0 && <Text dimColor>{lines.join("\n")}</Text>}
    </Box>
  );
}

export function ReviewPanel({ edit, allow, demo }: { edit: Edit; allow: boolean; demo: boolean }) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Update({plain(edit.path)}) {demo && <Text color={orange}>· in memory</Text>}</Text>
      {[edit.before, edit.after].map((block, side) => block === "" ? null :
        block.split("\n").map((line, i) => (
          <Text key={side + ":" + i} color={side ? "greenBright" : "redBright"}
            backgroundColor={side ? "#173824" : "#462627"}>
            {String(edit.start + i).padStart(4)} {side ? "+" : "-"} {line.replaceAll("\t", "→   ")}
          </Text>
        )))}
      <Box flexDirection="column" marginTop={1}>
        <Text bold>Apply this change?</Text>
        <Text color={allow ? lilac : undefined}>{allow ? "❯" : " "} 1. Yes, once</Text>
        <Text color={!allow ? lilac : undefined}>{!allow ? "❯" : " "} 2. No, keep the file unchanged</Text>
        <Text dimColor>↑↓ select · Enter confirm · Esc cancel</Text>
      </Box>
    </Box>
  );
}

export function Picker({ profiles, selected }: { profiles: Profile[]; selected: number }) {
  return (
    <Box flexDirection="column" marginY={1}>
      <Text bold>Choose a model</Text>
      {profiles.map(({ provider, model, missing }, i) => (
        <Text key={provider} color={selected === i ? lilac : undefined}>
          {selected === i ? "❯ " : "  "}{provider.padEnd(12)}
          {missing.length ? <Text dimColor>Set {missing.join(", ")}</Text> : plain(model)}
        </Text>
      ))}
      <Text dimColor>Switching clears chat context. No request is sent until you submit.</Text>
      <Text dimColor>↑↓ select · Enter choose · Esc back</Text>
    </Box>
  );
}
