import { Box, Text } from "ink";
import { escapeControl, projectDetailLines, windowAround, wrapToWidth, type ProjectsData } from "../navigation.ts";
import type { Loaded } from "../state.ts";

export interface ProjectsScreenProps {
  data?: Loaded<ProjectsData>;
  selected: number;
  /** The terminal size: the screen cuts its own rows to it, counting wide characters and wrapped lines. */
  rows?: number;
  columns?: number;
  /** How many detail lines are scrolled off the top. */
  scroll?: number;
}

/** The width of the header line (title and five tabs); a narrower terminal wraps it. */
const TABS_WIDTH = 80;

/** One screen row; every row is cut to the terminal width beforehand, so the terminal never wraps one. */
interface Row {
  text: string;
  error?: boolean;
  dim?: boolean;
  bold?: boolean;
  cyan?: boolean;
  line?: number;
}

/** The registered projects and, for the selected one, its config: read-only, with the file and the command that changes it. */
export function ProjectsScreen({ data, selected, rows = 24, columns = 80, scroll = 0 }: ProjectsScreenProps) {
  if (!data) return <Text>Reading the project registry...</Text>;
  if (data.error !== undefined) return <Text color="red">Could not read the registered projects: {data.error}</Text>;
  const { registry, projects } = data.value;
  const wrap = (text: string, style: Omit<Row, "text"> = {}): Row[] => wrapToWidth(text, columns).map((piece) => ({ text: piece, ...style }));
  const render = (list: Row[]) =>
    list.map((row, index) => (
      <Text key={index} bold={row.bold} dimColor={row.dim} color={row.error ? "red" : row.cyan ? "cyan" : undefined}>
        {row.text}
      </Text>
    ));
  if (!projects.length) {
    return <Box flexDirection="column">{render([...wrap(`Projects (${registry})`, { bold: true }), ...wrap("No registered projects. Register one with: factory add --repo <path>")])}</Box>;
  }
  const row = Math.min(selected, projects.length - 1);
  const project = projects[row]!;
  const title = wrap(`Projects (${registry}), read-only`, { bold: true });
  const file = escapeControl(project.configPath);
  const change = wrap(project.rewritable ? `To change it, edit ${file} by hand, or rewrite it with: factory init --repo <repo> --force` : `To change it, edit ${file} by hand.`);
  const hint = wrap("Up/Down or j/k pick a project, d/u scroll the details, r reads them again.", { dim: true });
  // Rows left under the tabs and their margin, before the fixed parts and the two blank rows between the blocks.
  const available = rows - Math.ceil(TABS_WIDTH / columns) - 1;
  const listRows = Math.min(projects.length, Math.max(3, Math.floor(available / 4)));
  const { start, end } = windowAround(projects.length, row, listRows);
  const names: Row[] = projects.slice(start, end).map((p, offset) => {
    const text = `${start + offset === row ? ">" : " "} ${escapeControl(p.name)}${p.error === undefined ? "" : "  (config problem)"}`;
    const pieces = wrapToWidth(text, columns - 1);
    return { text: pieces[0]! + (pieces.length > 1 ? "…" : ""), cyan: start + offset === row };
  });
  const cut: Row[] = end - start < projects.length ? wrap(`Projects ${start + 1}-${end} of ${projects.length}.`, { dim: true }) : [];
  const budget = Math.max(2, available - title.length - names.length - cut.length - 2 - change.length - hint.length);

  const lines = projectDetailLines(project);
  const first = Math.min(scroll, lines.length - 1);
  const above = first > 0 ? 1 : 0;
  const flat = lines.slice(first).flatMap((line, index) => wrap(line.text, { error: line.error, line: index }));
  let details: Row[];
  if (flat.length <= budget - above) details = flat;
  else {
    const shown = flat.slice(0, Math.max(1, budget - above - 1));
    const hidden = lines.length - first - new Set(shown.map((r) => r.line)).size;
    details = [...shown, { text: `… ${Math.max(1, hidden)} more lines`, dim: true }];
  }
  if (above) details = [{ text: `… ${first} lines above`, dim: true }, ...details];

  return (
    <Box flexDirection="column">
      {render(title)}
      {render(names)}
      {render(cut)}
      <Box flexDirection="column" marginTop={1}>
        {render(details)}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {render(change)}
        {render(hint)}
      </Box>
    </Box>
  );
}
