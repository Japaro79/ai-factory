import { Box, Text } from "ink";
import type { AgentId } from "../../harness/rules.ts";
import { escapeControl, windowAround } from "../navigation.ts";
import type { Loaded, ModelPreview, ModelsTable, Outcome, OutputLine, ProjectRoles } from "../state.ts";
import { IgnoredHint, OutputLines } from "./OutputLines.tsx";

/**
 * Where the Models screen is: the subagent table, the AI per factory role (read-only), the inline editor of one model,
 * a running step, the dry-run preview of a change or its result.
 */
export type ModelsView =
  | { kind: "list"; notice?: string }
  | { kind: "roles" }
  /** The inline editor; while `selected`, the first key replaces (or Backspace clears) the whole value. */
  | { kind: "edit"; subagent: string; agent: AgentId; current?: string; text: string; selected: boolean }
  | { kind: "busy"; message: string }
  | { kind: "preview"; preview: ModelPreview; typed: string }
  | { kind: "result"; subagent: string; agent: AgentId; outcome: Outcome };

export interface ModelsScreenProps {
  table?: Loaded<ModelsTable>;
  roles?: Loaded<ProjectRoles[]>;
  selected: number;
  column: number;
  view: ModelsView;
  /** The most rows a list or an output shows, so the prompt under it stays on screen. */
  maxLines?: number;
  /** A y was ignored because the prompt was not painted yet. */
  ignored?: boolean;
}

const CELL = 22;
const shown = (model: string | undefined) => model ?? "default";
/** One table cell: the model (or default), cut to fit, in brackets when selected. */
function cell(model: string | undefined, selected: boolean): string {
  const text = shown(model);
  const fitted = text.length > CELL - 3 ? `${text.slice(0, CELL - 4)}…` : text;
  return (selected ? `[${fitted}]` : ` ${fitted} `).padEnd(CELL);
}
const change = (preview: ModelPreview) => `${preview.subagent} on ${preview.agent}: ${shown(preview.from)} -> ${shown(preview.to)}`;

/** The model per subagent and agent from harness.json, its editor, and the AI per factory role of each project. */
export function ModelsScreen(props: ModelsScreenProps) {
  const { view } = props;
  switch (view.kind) {
    case "list":
      return <ModelsTableView {...props} notice={view.notice} />;
    case "roles":
      return <RolesView roles={props.roles} maxLines={props.maxLines} />;
    case "edit":
      return (
        <Box flexDirection="column">
          {view.selected ? (
            <Text>
              {`Model for ${view.subagent} on ${view.agent}: `}
              <Text inverse>{`[${view.text}]`}</Text>
            </Text>
          ) : (
            <Text>{`Model for ${view.subagent} on ${view.agent}: ${view.text}_`}</Text>
          )}
          <Text>{`current: ${shown(view.current)}`}</Text>
          <Text dimColor>
            {view.selected ? "Typing replaces the selected value, Backspace clears it. " : ""}Enter previews the change, Esc cancels. An empty value
            means the agent's default.
          </Text>
        </Box>
      );
    case "busy":
      return <Text>{view.message}</Text>;
    case "preview": {
      const { preview } = view;
      const ready = preview.changed && preview.outcome.code === 0;
      return (
        <Box flexDirection="column">
          <Text bold>Preview: {change(preview)} (nothing written)</Text>
          <Text>File: {preview.file}</Text>
          <Text>{"A backup is taken first; undo with factory setup restore <id>."}</Text>
          <OutputLines lines={preview.outcome.lines} max={props.maxLines} />
          {ready ? (
            <>
              <Text color="yellow">Press y to save it; any other key cancels.</Text>
              <IgnoredHint shown={props.ignored} />
            </>
          ) : (
            <Text color={preview.outcome.code === 0 ? undefined : "red"}>Nothing to save. Press any key to go back.</Text>
          )}
        </Box>
      );
    }
    case "result": {
      const saved = view.outcome.code === 0;
      return (
        <Box flexDirection="column">
          <Text bold>{saved ? `Saved: ${view.subagent} on ${view.agent}` : `Not saved (exit ${view.outcome.code})`}</Text>
          <OutputLines lines={view.outcome.lines} max={props.maxLines} />
          {saved ? (
            <>
              <Text>factory setup sync applies it to the installed agents.</Text>
              <Text color="yellow">{`s previews factory setup sync --agent ${view.agent}; any other key goes back.`}</Text>
            </>
          ) : (
            <Text dimColor>Press any key to go back.</Text>
          )}
        </Box>
      );
    }
  }
}

function ModelsTableView({ table, selected, column, maxLines, notice }: ModelsScreenProps & { notice?: string }) {
  if (!table) return <Text>Reading harness.json...</Text>;
  if (table.error !== undefined) return <Text color="red">Could not read the subagent models: {table.error}</Text>;
  const { file, agents, subagents, problem } = table.value;
  if (problem) {
    return (
      <Box flexDirection="column">
        <Text bold>{`Subagent models (${file})`}</Text>
        <Text color="red">{escapeControl(problem)}</Text>
        <Text dimColor>Models cannot be shown or edited until the file is fixed. Fix it by hand, then open factory config again. p still shows the AI per factory role.</Text>
      </Box>
    );
  }
  const width = Math.max(...subagents.map((s) => s.name.length), "subagent".length) + 2;
  const { start, end } = windowAround(subagents.length, selected, maxLines ?? subagents.length);
  return (
    <Box flexDirection="column">
      <Text bold>{`Subagent models (${file})`}</Text>
      <Text>{`  ${"subagent".padEnd(width)}${agents.map((agent) => ` ${agent}`.padEnd(CELL)).join("")}`}</Text>
      {subagents.slice(start, end).map((row, offset) => {
        const index = start + offset;
        const current = index === selected;
        return (
          <Text key={row.name} color={current ? "cyan" : undefined}>
            {`${current ? ">" : " "} ${row.name.padEnd(width)}${agents.map((agent, c) => cell(row.models[agent], current && c === column)).join("")}`.trimEnd()}
          </Text>
        );
      })}
      {end - start < subagents.length && <Text dimColor>{`Rows ${start + 1}-${end} of ${subagents.length}.`}</Text>}
      <Box flexDirection="column" marginTop={1}>
        {notice && <Text>{notice}</Text>}
        <Text dimColor>Up/Down or j/k pick a subagent, Left/Right or h/l an agent, Enter edits the model, p shows the AI per factory role.</Text>
      </Box>
    </Box>
  );
}

/** The provider and model of each role per registered project, with the file and key to edit by hand. */
function RolesView({ roles, maxLines }: { roles?: Loaded<ProjectRoles[]>; maxLines?: number }) {
  const body = (): OutputLine[] | string => {
    if (!roles) return "Reading the registered projects...";
    if (roles.error !== undefined) return `Could not read the registered projects: ${roles.error}`;
    if (!roles.value.length) return "No registered projects. Register one with: factory add --repo <path>";
    const lines: OutputLine[] = [];
    for (const project of roles.value) {
      lines.push({ text: `Project ${project.name}: ${project.configPath}`, error: false });
      if (project.error !== undefined) lines.push({ text: `  ${project.error}`, error: true });
      const width = Math.max(0, ...(project.roles ?? []).map((r) => r.role.length)) + 2;
      for (const r of project.roles ?? []) lines.push({ text: `  ${r.role.padEnd(width)}${r.provider.padEnd(8)}${r.model}`, error: false });
    }
    // Names, paths and models come from the registry and the configs: control characters are shown as escapes.
    return lines.map((line) => ({ ...line, text: escapeControl(line.text) }));
  };
  const content = body();
  return (
    <Box flexDirection="column">
      <Text bold>AI per factory role (read-only)</Text>
      {typeof content === "string" ? <Text>{content}</Text> : <OutputLines lines={content} max={maxLines} />}
      <Box flexDirection="column" marginTop={1}>
        <Text>{"No config writer exists yet: edit <role>.provider and <role>.model in that file."}</Text>
        <Text dimColor>Claude is the default when a role names no provider. p or Esc goes back to the subagent models.</Text>
      </Box>
    </Box>
  );
}
