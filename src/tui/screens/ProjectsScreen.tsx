import { Box, Text } from "ink";
import { capRows, escapeControl, windowAround, wrappedRows, type ProjectsData } from "../navigation.ts";
import type { Loaded, OutputLine } from "../state.ts";
import { OutputLines } from "./OutputLines.tsx";

export interface ProjectsScreenProps {
  data?: Loaded<ProjectsData>;
  selected: number;
  /** The most rows the list and the details show, so the hints under them stay on screen. */
  maxLines?: number;
  /** The terminal width, so a long path that wraps is counted in rows. */
  columns?: number;
}

/** The registered projects and, for the selected one, its config: read-only, with the file and the command that changes it. */
export function ProjectsScreen({ data, selected, maxLines, columns = 80 }: ProjectsScreenProps) {
  if (!data) return <Text>Reading the project registry...</Text>;
  if (data.error !== undefined) return <Text color="red">Could not read the registered projects: {data.error}</Text>;
  const { registry, projects } = data.value;
  if (!projects.length) {
    return (
      <Box flexDirection="column">
        <Text bold>{`Projects (${registry})`}</Text>
        <Text>{"No registered projects. Register one with: factory add --repo <path>"}</Text>
      </Box>
    );
  }
  const row = Math.min(selected, projects.length - 1);
  const project = projects[row]!;
  const budget = maxLines ?? 15;
  const listRows = Math.min(projects.length, Math.max(3, Math.floor(budget / 3)));
  const { start, end } = windowAround(projects.length, row, listRows);
  const details: OutputLine[] = [
    { text: `Repository: ${project.repoPath ?? "unknown"}`, error: false },
    { text: `Config file: ${project.configPath}`, error: false },
    ...(project.error === undefined ? [] : [{ text: project.error, error: true }]),
    ...(project.summary ?? []).map((text) => ({ text, error: false })),
    ...(project.roles ?? []).map((r) => ({ text: `${r.role.padEnd(20)}${r.provider.padEnd(8)}${r.model}`, error: false })),
  ].map((line) => ({ ...line, text: escapeControl(line.text) }));
  const file = escapeControl(project.configPath);
  const change = project.rewritable ? `To change it, edit ${file} by hand, or rewrite it with: factory init --repo <repo> --force` : `To change it, edit ${file} by hand.`;
  // The rows the lines under the details need once wrapped (a long path takes several), kept out of the details budget.
  const detailRows = Math.max(3, budget - listRows - (wrappedRows(change, columns) - 1));
  const capped = capRows(details, detailRows, columns);
  return (
    <Box flexDirection="column">
      <Text bold>{`Projects (${registry}), read-only`}</Text>
      {projects.slice(start, end).map((p, offset) => (
        <Text key={`${p.name}-${start + offset}`} color={start + offset === row ? "cyan" : undefined}>
          {`${start + offset === row ? ">" : " "} ${escapeControl(p.name)}${p.error === undefined ? "" : "  (config problem)"}`}
        </Text>
      ))}
      {end - start < projects.length && <Text dimColor>{`Projects ${start + 1}-${end} of ${projects.length}.`}</Text>}
      <Box flexDirection="column" marginTop={1}>
        <OutputLines lines={capped.shown} hidden={capped.hidden} />
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text>{change}</Text>
        <Text dimColor>Up/Down or j/k pick a project, r reads them again.</Text>
      </Box>
    </Box>
  );
}
