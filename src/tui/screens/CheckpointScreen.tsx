import { Box, Text } from "ink";
import { checkChoices, type CheckChoice, type CheckpointPreview, type CheckpointStatus } from "../checkpointState.ts";
import { windowAround } from "../navigation.ts";
import type { Loaded, Outcome } from "../state.ts";
import { IgnoredHint, OutputLines } from "./OutputLines.tsx";

/** Where the Checkpoint screen is: the status and switches, a running step, the preview of a switch or its result. */
export type CheckView =
  | { kind: "list"; notice?: string }
  | { kind: "busy"; message: string }
  | { kind: "preview"; preview: CheckpointPreview }
  | { kind: "result"; choice: CheckChoice; outcome: Outcome };

export interface CheckpointScreenProps {
  status?: Loaded<CheckpointStatus>;
  selected: number;
  view: CheckView;
  /** The most rows an output shows, so the prompt under it stays on screen. */
  maxLines?: number;
  /** A y was ignored because the prompt was not painted yet. */
  ignored?: boolean;
}

const shown = (value: string | undefined) => value ?? "unset";
const label = (choice: CheckChoice) => `Switch ${choice.mode} ${choice.scope === "repo" ? "for this repository" : "globally"}`;

/** The effective Checkpoint mode and where it comes from, the global and per-repository switches, and their editor. */
export function CheckpointScreen({ status, selected, view, maxLines, ignored }: CheckpointScreenProps) {
  switch (view.kind) {
    case "busy":
      return <Text>{view.message}</Text>;
    case "preview": {
      const { preview } = view;
      const ready = preview.changed && preview.outcome.code === 0;
      return (
        <Box flexDirection="column">
          <Text bold>Preview: {label(preview.choice)} (nothing written)</Text>
          <Text>File: {preview.file}</Text>
          <Text>{"A backup is taken first; undo with factory setup restore <id>."}</Text>
          <OutputLines lines={preview.outcome.lines} max={maxLines} />
          {ready ? (
            <>
              <Text color="yellow">Press y to switch it; any other key cancels.</Text>
              <IgnoredHint shown={ignored} />
            </>
          ) : <Text>Nothing to switch. Press any key to go back.</Text>}
        </Box>
      );
    }
    case "result": {
      const saved = view.outcome.code === 0;
      return (
        <Box flexDirection="column">
          <Text bold>{saved ? `Switched: ${label(view.choice)}` : `Not switched (exit ${view.outcome.code})`}</Text>
          <OutputLines lines={view.outcome.lines} max={maxLines} />
          <Text dimColor>Press any key to go back.</Text>
        </Box>
      );
    }
    case "list":
      break;
  }
  if (!status) return <Text>Reading the Checkpoint switches...</Text>;
  if (status.error !== undefined) return <Text color="red">Could not read the Checkpoint status: {status.error}</Text>;
  const s = status.value;
  const choices = checkChoices(s);
  const { start, end } = windowAround(choices.length, selected, maxLines ?? choices.length);
  return (
    <Box flexDirection="column">
      <Text bold>{`Checkpoint: ${s.mode.on ? "on" : "off"} (decided by ${s.mode.decidedBy})`}</Text>
      <Text>{`Global:      ${shown(s.global)}  (${s.globalFile})`}</Text>
      {s.repoRoot ? <Text>{`Repository:  ${shown(s.repo)}  (${s.repoFile})`}</Text> : <Text>{s.gitMissing ? "git is not installed or not on PATH, so repositories cannot be checked: only the global switch is available." : "Not inside a git repository: only the global switch is available."}</Text>}
      {s.globalProblem && <Text color="red">{s.globalProblem}</Text>}
      <Text dimColor>An explicit off anywhere wins; then an explicit on; nobody choosing means on.</Text>
      <Box flexDirection="column" marginTop={1}>
        {choices.slice(start, end).map((choice, offset) => (
          <Text key={`${choice.scope}-${choice.mode}`} color={start + offset === selected ? "cyan" : undefined}>
            {`${start + offset === selected ? ">" : " "} ${label(choice)}`}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {view.notice && <Text>{view.notice}</Text>}
        <Text dimColor>Up/Down or j/k pick a switch, Enter previews it, r reads the files again.</Text>
      </Box>
    </Box>
  );
}
