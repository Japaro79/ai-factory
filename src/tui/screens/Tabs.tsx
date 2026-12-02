import { Box, Text } from "ink";
import { tabLines, type ScreenId } from "../navigation.ts";

/** The header: every screen with its number key, the current one in brackets, laid out in rows that fit the terminal. */
export function Tabs({ current, columns = 80 }: { current: ScreenId; columns?: number }) {
  return (
    <Box flexDirection="column">
      {tabLines(current, columns).map((line, row) => (
        <Box key={row}>
          {line.map((piece, index) =>
            piece.title ? (
              <Text key={index} bold>
                {piece.text}
              </Text>
            ) : piece.current ? (
              <Text key={index} bold color="cyan">
                {piece.text}
              </Text>
            ) : (
              <Text key={index} dimColor={!piece.ready}>
                {piece.text}
              </Text>
            ),
          )}
        </Box>
      ))}
    </Box>
  );
}
