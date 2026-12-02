import { Box, Text } from "ink";
import { capLines } from "../navigation.ts";
import type { OutputLine } from "../state.ts";

/**
 * What a command printed, in its order; stderr lines in red. With `max`, a longer output shows its first lines and a
 * "… N more lines" line, so the prompt under it stays on screen.
 */
/** Shown under a ready prompt after a y that came before the prompt was on screen: that y wrote nothing. */
export function IgnoredHint({ shown }: { shown?: boolean }) {
  return shown ? <Text>That y came when the prompt was not on screen yet, so nothing was written. Press y again to confirm.</Text> : null;
}

export function OutputLines({ lines, max }: { lines: OutputLine[]; max?: number }) {
  const { shown, hidden } = max === undefined ? { shown: lines, hidden: 0 } : capLines(lines, max);
  return (
    <Box flexDirection="column">
      {shown.map((line, index) => (
        <Text key={index} color={line.error ? "red" : undefined}>
          {line.text}
        </Text>
      ))}
      {hidden > 0 && <Text dimColor>{`… ${hidden} more lines`}</Text>}
    </Box>
  );
}
