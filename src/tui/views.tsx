import { basename } from "node:path";
import { Box, Text } from "ink";
import type { Profile } from "../providers/profiles.js";
import type { Observation } from "../task.js";
import { plain, redact } from "../terminal.js";
import { version } from "../version.js";
import type { Proposal } from "../tools/project.js";

export const orange = "#e28d6d";
export const lilac = "#b6b2ff";
export const commands = [
  ["/model", "Choose a provider and model"],
  ["/context", "See usage and retained history"],
  ["/mode", "Cycle Build, Plan and Issues"],
  ["/issues", "Open GitHub Issues"],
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
      <Text bold color={orange}>▟██▙  Coding Agent  v{version}</Text>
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
        <Text bold color={orange}>Coding Agent <Text dimColor color="white">v{version}</Text></Text>
        <Text>{demo ? "Offline demo · Changes stay in memory" : "Work in this folder or start a project."}</Text>
        <Box marginTop={1}><Text bold color={orange}>Getting started</Text></Box>
        <Text>{demo ? "Press Enter to fix the 1.5 s export bug." : "Attach a file with @path or ask me to explore."}</Text>
        <Text>Type / for commands or /model to switch.</Text>
        <Box marginTop={1}><Text dimColor>Ctrl+O details · Esc cancel</Text></Box>
      </Box>
    </Box>
  );
}

export function ResultLine({ result, expanded }: { result: Observation; expanded: boolean }) {
  const read = result.name === "read_file";
  const [first, ...lines] = redact(result.output).split("\n");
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

export function ReviewPanel({ edit, allow, demo }: { edit: Proposal; allow: boolean; demo: boolean }) {
  return (
    <Box flexDirection="column" marginTop={1}>
      {"kind" in edit ? <>
        <Text bold>{edit.kind}({plain(edit.path)})</Text>
        {edit.details && <Text color={edit.kind === "run_command" ? "yellow" : undefined}>{plain(edit.details)}</Text>}
      </> : <>
      <Text bold>Update({plain(edit.path)}) {demo && <Text color={orange}>· in memory</Text>}</Text>
      {[edit.before, edit.after].map((block, side) => block === "" ? null :
        block.split("\n").map((line, i) => (
          <Text key={side + ":" + i} color={side ? "greenBright" : "redBright"}
            backgroundColor={side ? "#173824" : "#462627"}>
            {String(edit.start + i).padStart(4)} {side ? "+" : "-"} {line.replaceAll("\t", "→   ")}
          </Text>
        )))}
      </> }
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{"kind" in edit ? "Allow this action?" : "Apply this change?"}</Text>
        <Text color={allow ? lilac : undefined}>{allow ? "❯" : " "} 1. Yes, once</Text>
        <Text color={!allow ? lilac : undefined}>{!allow ? "❯" : " "} 2. No, decline</Text>
        <Text dimColor>↑↓ select · Enter confirm · Esc cancel</Text>
      </Box>
    </Box>
  );
}
