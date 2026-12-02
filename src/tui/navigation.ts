import type { AgentId } from "../harness/rules.ts";
import type { AgentsView } from "./screens/AgentsScreen.tsx";
import type { CheckView } from "./screens/CheckpointScreen.tsx";
import type { ModelsView } from "./screens/ModelsScreen.tsx";
import { checkChoices, type CheckChoice, type CheckpointPreview, type CheckpointStatus } from "./checkpointState.ts";
import { agentActions, type AgentAction, type AgentsOverview, type AgentStatus, type Loaded, type ModelPreview, type ModelsTable, type Outcome, type OutputLine, type ProjectRoles, type SavedModel, type Settings } from "./state.ts";

/**
 * The screens of `factory config` and the pure navigation over them, with no Ink import. The keys 1-5 pick them.
 */

export const SCREENS = [
  { id: "agents", label: "Agents", ready: true },
  { id: "models", label: "Models", ready: true },
  { id: "checkpoint", label: "Checkpoint", ready: true },
  { id: "projects", label: "Projects", ready: true },
  { id: "health", label: "Health", ready: true },
] as const;

export type ScreenId = (typeof SCREENS)[number]["id"];

/** The screen after (or before, with back) the current one, wrapping around. */
export function nextScreen(current: ScreenId, back = false): ScreenId {
  const index = SCREENS.findIndex((s) => s.id === current);
  const next = (index + (back ? SCREENS.length - 1 : 1)) % SCREENS.length;
  return SCREENS[next]!.id;
}

/** The screen a number key selects ("1" is the first), or undefined for any other key. */
export function screenForKey(input: string): ScreenId | undefined {
  if (!/^[1-9]$/.test(input)) return undefined;
  return SCREENS[Number(input) - 1]?.id;
}

/** A list selection moved by one step, kept inside the list. */
export const moveSelection = (index: number, step: number, length: number): number => Math.max(0, Math.min(length - 1, index + step));

/** The step a key asks for: arrows and j/k move by one, anything else does not move. */
export function stepForKey(input: string, key: { upArrow: boolean; downArrow: boolean }): number {
  if (key.upArrow || input === "k") return -1;
  if (key.downArrow || input === "j") return 1;
  return 0;
}

/** The column step a key asks for: left and right arrows and h/l move by one, anything else does not move. */
export function columnStepForKey(input: string, key: { leftArrow: boolean; rightArrow: boolean }): number {
  if (key.leftArrow || input === "h") return -1;
  if (key.rightArrow || input === "l") return 1;
  return 0;
}

/** What typed text adds to an inline editor: the printable characters only, never control or escape characters. */
export const printable = (input: string): string => input.replace(/[\u0000-\u001F\u007F-\u009F]/g, "");

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * One key in an inline editor that opens with its value selected: while selected, typing replaces the whole value and
 * Backspace clears it; afterwards typing appends and Backspace deletes the last character.
 */
export function editValue(text: string, selected: boolean, key: { erase: true } | { typed: string }): { text: string; selected: false } {
  if ("erase" in key) return { text: selected ? "" : [...graphemes.segment(text)].slice(0, -1).map((g) => g.segment).join(""), selected: false };
  return { text: (selected ? "" : text) + key.typed, selected: false };
}

/** Text with control characters shown as escapes (`\n`, `\x1b`), so a name or path can never break the screen. */
export const escapeControl = (text: string): string =>
  text.replace(/[\u0000-\u001F\u007F-\u009F]/g, (c) => ({ "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

const ZERO_WIDTH = /^[\p{Cc}\p{Cf}\p{Mn}\p{Me}]+$/u;
// A whole emoji (flags, ZWJ families, skin tones, keycaps): one grapheme that takes two columns.
const EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}/u;

/** The terminal columns one grapheme takes, as Ink counts them (string-width): 2 for East Asian wide characters and emoji. */
function graphemeWidth(grapheme: string): number {
  if (ZERO_WIDTH.test(grapheme)) return 0;
  if (EMOJI.test(grapheme)) return 2;
  if (EMOJI_PRESENTATION.test(grapheme)) return 2;
  const code = grapheme.codePointAt(0)!;
  const wide =
    (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x3fffd);
  return wide ? 2 : 1;
}

/** The terminal columns a text takes, counted per grapheme the way Ink measures it. */
export const textWidth = (text: string): number => [...graphemes.segment(text)].reduce((sum, g) => sum + graphemeWidth(g.segment), 0);

/** The text cut into pieces of at most `columns` terminal columns, so the screen, not the terminal, decides every row. */
export function wrapToWidth(text: string, columns: number): string[] {
  const limit = Math.max(2, columns);
  const pieces: string[] = [];
  let piece = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const width = graphemeWidth(segment);
    if (used + width > limit) {
      pieces.push(piece);
      piece = "";
      used = 0;
    }
    piece += segment;
    used += width;
  }
  return [...pieces, piece];
}

/** One piece of the header: its text and whether it is the open screen or the title. */
export interface TabPiece {
  text: string;
  title?: boolean;
  current?: boolean;
  ready?: boolean;
}

/** The header laid out in rows of at most `columns` columns, a piece never split, so its height is known before it renders. */
export function tabLines(current: ScreenId, columns: number): TabPiece[][] {
  const pieces: TabPiece[] = [
    { text: "AI Factory config ", title: true },
    ...SCREENS.map((screen, index): TabPiece => {
      const label = `${index + 1} ${screen.label}`;
      return screen.id === current ? { text: ` [${label}]`, current: true } : { text: `  ${label} `, ready: screen.ready };
    }),
  ];
  const lines: TabPiece[][] = [[]];
  let used = 0;
  for (const piece of pieces) {
    const width = textWidth(piece.text);
    if (used + width > columns && lines.at(-1)!.length) {
      lines.push([]);
      used = 0;
      lines.at(-1)!.push({ ...piece, text: piece.text.trimStart() });
      used = textWidth(piece.text.trimStart());
      continue;
    }
    lines.at(-1)!.push(piece);
    used += width;
  }
  return lines;
}

/** The rows of Projects details a project shows: its repository, config, config problem, summary and roles. */
export function projectDetailLines(project: ProjectRoles): OutputLine[] {
  return [
    { text: `Repository: ${project.repoPath ?? "unknown"}`, error: false },
    { text: `Config file: ${project.configPath}`, error: false },
    ...(project.error === undefined ? [] : [{ text: project.error, error: true }]),
    ...(project.summary ?? []).map((text) => ({ text, error: false })),
    ...(project.roles ?? []).map((r) => ({ text: `${r.role.padEnd(20)}${r.provider.padEnd(8)}${r.model}`, error: false })),
  ].map((line) => ({ ...line, text: escapeControl(line.text) }));
}

/** The terminal height, with 24 rows when the terminal reports none (a pipe, a test). */
export const terminalRows = (rows: number | undefined): number => (rows && rows > 0 ? rows : 24);

/** How many output lines fit when a screen keeps `reserved` rows for its own text; never fewer than 3. */
export const outputBudget = (rows: number, reserved: number): number => Math.max(3, rows - reserved);

/** The first lines of a long output that fit in `max` rows, the last row saying how many more there are. */
export function capLines<T>(lines: T[], max: number): { shown: T[]; hidden: number } {
  if (lines.length <= max) return { shown: lines, hidden: 0 };
  const shown = lines.slice(0, Math.max(1, max - 1));
  return { shown, hidden: lines.length - shown.length };
}

/** The slice of a list that fits in `size` rows while keeping the selected row visible. */
export function windowAround(length: number, selected: number, size: number): { start: number; end: number } {
  if (length <= size) return { start: 0, end: length };
  const start = Math.max(0, Math.min(length - size, selected - Math.floor(size / 2)));
  return { start, end: start + size };
}

/**
 * The keys and events of `factory config` as one pure model, with no Ink import. Everything a key is routed by (the
 * screen, both views, every selection and the loaded data it needs) lives in one model that `reduce` replaces
 * synchronously, so each key of a stdin chunk acts on the result of the key before it, never on a stale render.
 */

/** The fields of an Ink key press the model reads. */
export interface KeyInfo {
  upArrow: boolean;
  downArrow: boolean;
  leftArrow: boolean;
  rightArrow: boolean;
  return: boolean;
  escape: boolean;
  tab: boolean;
  shift: boolean;
  backspace: boolean;
  delete: boolean;
  ctrl: boolean;
  meta: boolean;
  super?: boolean;
  hyper?: boolean;
  eventType?: "press" | "repeat" | "release";
}

/** A confirmation is an unmodified y pressed once; Ctrl+y, Alt+y, ESC y and a key release are other keys, and cancel. */
export const isConfirm = (input: string, key: KeyInfo): boolean =>
  input === "y" && !key.ctrl && !key.meta && !key.super && !key.hyper && (key.eventType === undefined || key.eventType === "press");

/** Whether a write to the terminal carries a confirmation prompt, however the terminal's width wrapped or colored it. */
export const isPaintedWrite = (text: string): boolean => {
  // Wrapping turns a space into a line break, so a run of whitespace is one space; the words must stay apart.
  const plain = text.replace(/\u001B\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ");
  return CONFIRM_MARKS.some((mark) => plain.includes(mark));
};

export interface Model {
  screen: ScreenId;
  agents?: AgentStatus[];
  settings?: Settings;
  agentsError?: string;
  selected: number;
  view: AgentsView;
  health?: Outcome;
  models?: Loaded<ModelsTable>;
  roles?: Loaded<ProjectRoles[]>;
  modelRow: number;
  modelColumn: number;
  modelsView: ModelsView;
  checkpoint?: Loaded<CheckpointStatus>;
  checkRow: number;
  checkView: CheckView;
  projects?: Loaded<ProjectsData>;
  projectRow: number;
  /** Whether the "Press y to ..." prompt of the ready preview now on a view has been written to the terminal. */
  painted: boolean;
  /** Whether a y was ignored because the prompt was not painted yet, so the preview says nothing was written. */
  ignoredConfirm?: boolean;
  /** How many detail lines of the selected project are scrolled off the top of the Projects screen (absent means none). */
  detailScroll?: number;
}

export const initialModel: Model = { screen: "agents", selected: 0, view: { kind: "list" }, modelRow: 0, modelColumn: 0, modelsView: { kind: "list" }, checkRow: 0, checkView: { kind: "list" }, projectRow: 0, painted: false };

/** The text both ready previews show; a write containing it is the proof that the prompt reached the terminal. */
export const CONFIRM_MARKS = ["Press y to run it", "Press y to save it", "Press y to switch it"] as const;

/** The registered projects with their configs, read-only. */
export interface ProjectsData {
  registry: string;
  projects: ProjectRoles[];
}

export type Event =
  | { type: "key"; input: string; key: KeyInfo }
  | { type: "painted" }
  | { type: "agentsLoaded"; overview: AgentsOverview }
  | { type: "agentsFailed"; error: string }
  | { type: "healthLoaded"; health: Outcome }
  | { type: "modelsLoaded"; models: Loaded<ModelsTable> }
  | { type: "rolesLoaded"; roles: Loaded<ProjectRoles[]> }
  | { type: "agentPreviewed"; agent: AgentId; action: AgentAction; outcome: Outcome }
  | { type: "agentFinished"; agent: AgentId; action: AgentAction; outcome: Outcome }
  | { type: "wrote" }
  | { type: "projectsLoaded"; projects: Loaded<ProjectsData> }
  | { type: "checkpointLoaded"; checkpoint: Loaded<CheckpointStatus> }
  | { type: "checkpointPreviewed"; preview: CheckpointPreview }
  | { type: "checkpointFailed"; choice: CheckChoice; outcome: Outcome }
  | { type: "checkpointSaved"; choice: CheckChoice; outcome: Outcome }
  | { type: "modelPreviewed"; preview: ModelPreview; typed: string }
  | { type: "modelFailed"; subagent: string; agent: AgentId; outcome: Outcome }
  | { type: "modelSaved"; subagent: string; agent: AgentId; outcome: SavedModel; typed: string };

/** What the container runs after a step: the only side effects of a key. */
export type Effect =
  | { kind: "quit" }
  | { kind: "previewAgent"; agent: AgentId; action: AgentAction }
  | { kind: "runAgent"; agent: AgentId; action: AgentAction }
  | { kind: "previewModel"; subagent: string; agent: AgentId; text: string }
  | { kind: "saveModel"; subagent: string; agent: AgentId; text: string; seen?: string }
  | { kind: "previewCheckpoint"; choice: CheckChoice }
  | { kind: "saveCheckpoint"; choice: CheckChoice };

export interface Step {
  model: Model;
  effects: Effect[];
}

const stay = (model: Model, ...effects: Effect[]): Step => ({ model, effects });

const previewAgent = (model: Model, agent: AgentId, action: AgentAction): Step =>
  stay({ ...model, view: { kind: "busy", message: `Previewing factory setup ${action} --agent ${agent} --dry-run...` } }, { kind: "previewAgent", agent, action });

/** The keys of the Models screen while it is not on its table; undefined when the table takes the key. */
function modelsKey(model: Model, input: string, key: KeyInfo): Step | undefined {
  const modelsView = model.modelsView;
  const back = (notice?: string): Model => ({ ...model, modelsView: { kind: "list", notice } });
  switch (modelsView.kind) {
    case "list":
      return undefined;
    case "busy":
      return stay(model);
    case "roles":
      return stay(input === "p" || input === "q" || key.escape ? back() : model);
    case "edit": {
      const { subagent, agent, text } = modelsView;
      if (key.escape) return stay(back("Cancelled; nothing changed."));
      if (key.return) return stay({ ...model, modelsView: { kind: "busy", message: `Previewing the ${subagent} model for ${agent}...` } }, { kind: "previewModel", subagent, agent, text });
      const edit = key.backspace || key.delete ? ({ erase: true } as const) : !key.ctrl && !key.meta && printable(input) ? { typed: printable(input) } : undefined;
      return stay(edit ? { ...model, modelsView: { ...modelsView, ...editValue(modelsView.text, modelsView.selected, edit) } } : model);
    }
    case "preview": {
      const { preview, typed } = modelsView;
      if (isConfirm(input, key) && preview.changed && preview.outcome.code === 0) {
        // The prompt must have reached the terminal: a y typed before it is neither a confirmation nor a cancel.
        if (!model.painted) return stay({ ...model, ignoredConfirm: true });
        const { subagent, agent } = preview;
        return stay({ ...model, modelsView: { kind: "busy", message: `Saving the ${subagent} model for ${agent} in harness.json...` } }, { kind: "saveModel", subagent, agent, text: typed, seen: preview.seen });
      }
      return stay(back("Cancelled; nothing changed."));
    }
    case "result":
      if (input === "s" && modelsView.outcome.code === 0) return previewAgent({ ...back(), screen: "agents" }, modelsView.agent, "sync");
      return stay(back());
  }
}

/** The switches the Checkpoint screen offers now, none while its status is unread. */
const choicesOf = (model: Model): CheckChoice[] => (model.checkpoint?.value ? checkChoices(model.checkpoint.value) : []);

/** The keys of the Checkpoint screen: a switch is previewed first and saved only by a painted, unmodified y. */
function checkpointKey(model: Model, input: string, key: KeyInfo): Step | undefined {
  const view = model.checkView;
  const back = (notice?: string): Model => ({ ...model, checkView: { kind: "list", notice } });
  switch (view.kind) {
    case "list": {
      const choices = choicesOf(model);
      const step = stepForKey(input, key);
      if (step) return stay({ ...model, checkRow: moveSelection(model.checkRow, step, choices.length) });
      const choice = choices[model.checkRow];
      if (key.return && choice) return stay({ ...model, checkView: { kind: "busy", message: `Previewing factory check mode ${choice.mode} --scope ${choice.scope}...` } }, { kind: "previewCheckpoint", choice });
      if (input === "r") return stay({ ...model, checkpoint: undefined });
      return undefined;
    }
    case "busy":
      return stay(model);
    case "preview": {
      const { preview } = view;
      if (isConfirm(input, key) && preview.changed && preview.outcome.code === 0) {
        if (!model.painted) return stay({ ...model, ignoredConfirm: true });
        const { choice } = preview;
        return stay({ ...model, checkView: { kind: "busy", message: `Switching Checkpoint ${choice.mode} for ${choice.scope}...` } }, { kind: "saveCheckpoint", choice });
      }
      return stay(back("Cancelled; nothing changed."));
    }
    case "result":
      return stay(back());
  }
}

/** One key, applied to the model: a ready preview is confirmed only by y, and only once its prompt is painted. */
function onKey(model: Model, input: string, key: KeyInfo): Step {
  const { view, screen } = model;
  if (view.kind === "preview") {
    if (isConfirm(input, key) && view.outcome.code === 0) {
      if (!model.painted) return stay({ ...model, ignoredConfirm: true });
      return stay({ ...model, view: { kind: "busy", message: `Running factory setup ${view.action} --agent ${view.agent}...` } }, { kind: "runAgent", agent: view.agent, action: view.action });
    }
    return stay({ ...model, view: { kind: "list", notice: "Cancelled; nothing changed." } });
  }
  if (view.kind === "result") return stay({ ...model, view: { kind: "list" } });
  if (view.kind === "busy") return stay(model);
  if (view.kind === "actions") {
    const step = stepForKey(input, key);
    if (step) return stay({ ...model, view: { ...view, index: moveSelection(view.index, step, view.actions.length) } });
    if (key.return) return previewAgent(model, view.agent, view.actions[view.index]!);
    return stay(key.escape || input === "q" ? { ...model, view: { kind: "list" } } : model);
  }
  if (screen === "models") {
    const taken = modelsKey(model, input, key);
    if (taken) return taken;
  }
  if (screen === "checkpoint") {
    const taken = checkpointKey(model, input, key);
    if (taken) return taken;
  }

  if (input === "q" || key.escape) return stay(model, { kind: "quit" });
  if (key.tab) return stay({ ...model, screen: nextScreen(screen, key.shift) });
  const chosen = screenForKey(input);
  if (chosen) return stay({ ...model, screen: chosen });

  const { agents, models } = model;
  if (screen === "agents" && agents) {
    const step = stepForKey(input, key);
    if (step) return stay({ ...model, selected: moveSelection(model.selected, step, agents.length) });
    const agent = agents[model.selected];
    if (key.return && agent) return stay({ ...model, view: { kind: "actions", agent: agent.agent, actions: agentActions(agent.installed), index: 0 } });
  } else if (screen === "models" && models?.value) {
    const table = models.value;
    const step = stepForKey(input, key);
    const columnStep = columnStepForKey(input, key);
    if (step) return stay({ ...model, modelRow: moveSelection(model.modelRow, step, table.subagents.length) });
    if (columnStep) return stay({ ...model, modelColumn: moveSelection(model.modelColumn, columnStep, table.agents.length) });
    if (key.return) {
      const entry = table.subagents[model.modelRow];
      const agent = table.agents[model.modelColumn];
      if (!entry || !agent) return stay(model);
      const current = entry.models[agent];
      return stay({ ...model, modelsView: { kind: "edit", subagent: entry.name, agent, current, text: current ?? "", selected: current !== undefined } });
    }
    if (input === "p") return stay({ ...model, roles: undefined, modelsView: { kind: "roles" } });
  } else if (screen === "health" && input === "r") {
    return stay({ ...model, health: undefined });
  } else if (screen === "projects") {
    const list = model.projects?.value?.projects;
    const step = stepForKey(input, key);
    if (list && step) return stay({ ...model, projectRow: moveSelection(model.projectRow, step, list.length), detailScroll: undefined });
    if (list?.length && (input === "d" || input === "u")) {
      const lines = projectDetailLines(list[Math.min(model.projectRow, list.length - 1)]!).length;
      const next = Math.max(0, Math.min(lines - 1, (model.detailScroll ?? 0) + (input === "d" ? 1 : -1)));
      return stay({ ...model, detailScroll: next || undefined });
    }
    if (input === "r") return stay({ ...model, projects: undefined, detailScroll: undefined });
  }
  return stay(model);
}

/** Applies one event to the model; the returned effects are the only things the container has to run. */
export function reduce(model: Model, event: Event): Step {
  switch (event.type) {
    case "key":
      return onKey(model, event.input, event.key);
    case "painted": {
      const readyAgents = model.view.kind === "preview" && model.view.outcome.code === 0;
      const readyModel = model.modelsView.kind === "preview" && model.modelsView.preview.changed && model.modelsView.preview.outcome.code === 0;
      const readyCheck = model.checkView.kind === "preview" && model.checkView.preview.changed && model.checkView.preview.outcome.code === 0;
      return stay((readyAgents || readyModel || readyCheck) && !model.painted ? { ...model, painted: true } : model);
    }
    case "agentsLoaded":
      return stay({ ...model, agents: event.overview.agents ?? model.agents, settings: event.overview.settings ?? model.settings, agentsError: event.overview.error });
    case "agentsFailed":
      return stay({ ...model, agentsError: event.error });
    case "healthLoaded":
      return stay({ ...model, health: event.health });
    case "modelsLoaded": {
      // A reload can shorten the table; the row stays inside it.
      const rows = event.models.value?.subagents.length ?? 0;
      return stay({ ...model, models: event.models, modelRow: Math.min(model.modelRow, Math.max(0, rows - 1)) });
    }
    case "rolesLoaded":
      return stay({ ...model, roles: event.roles });
    case "agentPreviewed":
      return stay({ ...model, view: { kind: "preview", agent: event.agent, action: event.action, outcome: event.outcome }, painted: false, ignoredConfirm: false });
    case "agentFinished":
      return stay({ ...model, view: { kind: "result", agent: event.agent, action: event.action, outcome: event.outcome } });
    case "wrote":
      // After a real write the doctor and the model table are read again the next time they show.
      return stay({ ...model, health: undefined, models: undefined });
    case "modelPreviewed":
      return stay({ ...model, modelsView: { kind: "preview", preview: event.preview, typed: event.typed }, painted: false, ignoredConfirm: false });
    case "modelFailed":
      return stay({ ...model, modelsView: { kind: "result", subagent: event.subagent, agent: event.agent, outcome: event.outcome } });
    case "projectsLoaded": {
      // A reload can shorten the list; the row stays inside it.
      const rows = event.projects.value?.projects.length ?? 0;
      return stay({ ...model, projects: event.projects, detailScroll: undefined, projectRow: Math.min(model.projectRow, Math.max(0, rows - 1)) });
    }
    case "checkpointLoaded": {
      const status = event.checkpoint.value;
      const rows = status ? checkChoices(status).length : 0;
      return stay({ ...model, checkpoint: event.checkpoint, checkRow: Math.min(model.checkRow, Math.max(0, rows - 1)) });
    }
    case "checkpointPreviewed":
      return stay({ ...model, checkView: { kind: "preview", preview: event.preview }, painted: false, ignoredConfirm: false });
    case "checkpointFailed":
      return stay({ ...model, checkView: { kind: "result", choice: event.choice, outcome: event.outcome } });
    case "checkpointSaved":
      return stay({ ...model, checkpoint: undefined, checkView: { kind: "result", choice: event.choice, outcome: event.outcome } });
    case "modelSaved":
      // The cell changed since the preview: nothing was written, and the fresh preview must be confirmed by a new y.
      if (event.outcome.stale) return stay({ ...model, models: undefined, modelsView: { kind: "preview", preview: event.outcome.stale, typed: event.typed }, painted: false, ignoredConfirm: false });
      return stay({ ...model, health: undefined, models: undefined, modelsView: { kind: "result", subagent: event.subagent, agent: event.agent, outcome: event.outcome } });
  }
}
