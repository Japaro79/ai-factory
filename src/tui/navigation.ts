/**
 * The screens of `factory config` and the pure navigation over them, with no Ink import. Checkpoint and Projects are
 * listed already so the keys 1-5 stay stable; they show "coming soon" until their screens land.
 */

export const SCREENS = [
  { id: "agents", label: "Agents", ready: true },
  { id: "models", label: "Models", ready: true },
  { id: "checkpoint", label: "Checkpoint", ready: false },
  { id: "projects", label: "Projects", ready: false },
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
export const printable = (input: string): string => input.replace(/[\u0000-\u001F\u007F]/g, "");

/**
 * One key in an inline editor that opens with its value selected: while selected, typing replaces the whole value and
 * Backspace clears it; afterwards typing appends and Backspace deletes the last character.
 */
export function editValue(text: string, selected: boolean, key: { erase: true } | { typed: string }): { text: string; selected: false } {
  if ("erase" in key) return { text: selected ? "" : text.slice(0, -1), selected: false };
  return { text: (selected ? "" : text) + key.typed, selected: false };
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
