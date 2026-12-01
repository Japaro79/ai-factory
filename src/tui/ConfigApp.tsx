import { Box, useApp, useInput, useStdout } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentId } from "../harness/rules.ts";
import { columnStepForKey, editValue, moveSelection, nextScreen, outputBudget, printable, SCREENS, screenForKey, stepForKey, terminalRows, type ScreenId } from "./navigation.ts";
import { AgentsScreen, type AgentsView } from "./screens/AgentsScreen.tsx";
import { ComingSoonScreen } from "./screens/ComingSoonScreen.tsx";
import { HealthScreen } from "./screens/HealthScreen.tsx";
import { ModelsScreen, type ModelsView } from "./screens/ModelsScreen.tsx";
import { Tabs } from "./screens/Tabs.tsx";
import { agentActions, type AgentAction, type AgentStatus, type Loaded, type ModelsTable, type Outcome, type ProjectRoles, type Settings, type TuiActions } from "./state.ts";

export interface ConfigAppProps {
  actions: TuiActions;
  /** Called once when the user quits, before Ink exits. */
  onQuit?: () => void;
}

/** The rows each screen keeps for its own text around a long output (tabs, lists, titles and the prompt). */
const RESERVED_ROWS = { agents: 14, models: 9, health: 6 } as const;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A step that rejected, shown like a failed command so the view always moves on. */
const failed = (error: unknown): Outcome => ({ code: 1, lines: [{ text: messageOf(error), error: true }] });

/** The terminal height, following resizes; 24 rows when the terminal reports none. */
function useRows(): number {
  const { stdout } = useStdout();
  const [rows, setRows] = useState(() => terminalRows((stdout as { rows?: number }).rows));
  useEffect(() => {
    const onResize = () => setRows(terminalRows((stdout as { rows?: number }).rows));
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  return rows;
}

/**
 * State that is also kept in a ref written at once. Ink hands every key of one stdin chunk to the handler before it
 * renders again, so a handler that read the rendered state would act on a view an earlier key of the chunk already left.
 * The handlers read the ref instead, so each key sees what the key before it did.
 */
function useLiveState<T>(initial: T): [T, (next: T) => void, { readonly current: T }] {
  const [value, setValue] = useState(initial);
  const live = useRef(value);
  const set = useCallback((next: T) => {
    live.current = next;
    setValue(next);
  }, []);
  return [value, set, live];
}

/**
 * The container of `factory config`: it owns the state, reads the keys and calls the state actions. The screens only
 * render the props it passes. A writing action always shows its dry run first and runs only after `y`.
 */
export function ConfigApp({ actions, onQuit }: ConfigAppProps) {
  const { exit } = useApp();
  const rows = useRows();
  const [screen, setScreen] = useState<ScreenId>("agents");
  const [agents, setAgents] = useState<AgentStatus[]>();
  const [settings, setSettings] = useState<Settings>();
  const [agentsError, setAgentsError] = useState<string>();
  const [selected, setSelected] = useState(0);
  const [view, setView, liveView] = useLiveState<AgentsView>({ kind: "list" });
  const [health, setHealth] = useState<Outcome>();
  const [models, setModels] = useState<Loaded<ModelsTable>>();
  const [roles, setRoles] = useState<Loaded<ProjectRoles[]>>();
  const [modelRow, setModelRow] = useState(0);
  const [modelColumn, setModelColumn] = useState(0);
  const [modelsView, setModelsView, liveModelsView] = useLiveState<ModelsView>({ kind: "list" });

  // Never rejects: a read that fails becomes a message, so the screen never stays on "Reading" or "busy".
  const reloadAgents = useCallback(async () => {
    try {
      const overview = await actions.loadOverview();
      if (overview.agents) setAgents(overview.agents);
      if (overview.settings) setSettings(overview.settings);
      setAgentsError(overview.error);
    } catch (error) {
      setAgentsError(messageOf(error));
    }
  }, [actions]);

  useEffect(() => {
    void reloadAgents();
  }, [reloadAgents]);

  useEffect(() => {
    if (screen === "health" && !health) void actions.loadHealth().then(setHealth, (error: unknown) => setHealth(failed(error)));
  }, [screen, health, actions]);

  useEffect(() => {
    if (screen === "models" && !models) void actions.loadModels().then(setModels, (error: unknown) => setModels({ error: messageOf(error) }));
  }, [screen, models, actions]);

  useEffect(() => {
    if (modelsView.kind === "roles" && !roles) void actions.loadRoles().then(setRoles, (error: unknown) => setRoles({ error: messageOf(error) }));
  }, [modelsView, roles, actions]);

  /** After a real write: the doctor and the model table are read again the next time they show. */
  const afterWrite = () => {
    setHealth(undefined);
    setModels(undefined);
  };

  const quit = () => {
    onQuit?.();
    exit();
  };

  /** Shows the dry run of an agent action on the Agents screen; only y runs it. */
  const previewAction = (agent: AgentId, action: AgentAction) => {
    setView({ kind: "busy", message: `Previewing factory setup ${action} --agent ${agent} --dry-run...` });
    void actions.preview(agent, action).then(
      (outcome) => setView({ kind: "preview", agent, action, outcome }),
      (error: unknown) => setView({ kind: "preview", agent, action, outcome: failed(error) }),
    );
  };

  /** Applies one key to the editor from its latest state, so keys typed faster than a render are all kept. */
  const editText = (key: Parameters<typeof editValue>[2]) => {
    const current = liveModelsView.current;
    if (current.kind === "edit") setModelsView({ ...current, ...editValue(current.text, current.selected, key) });
  };

  /** The keys of the Models screen while it is not on its table; true when the key was taken. */
  const modelsKeys = (input: string, key: Parameters<Parameters<typeof useInput>[0]>[1]): boolean => {
    const back = (notice?: string) => setModelsView({ kind: "list", notice });
    const modelsView = liveModelsView.current;
    switch (modelsView.kind) {
      case "list":
        return false;
      case "busy":
        return true;
      case "roles":
        if (input === "p" || input === "q" || key.escape) back();
        return true;
      case "edit": {
        const { subagent, agent, text } = modelsView;
        if (key.escape) back("Cancelled; nothing changed.");
        else if (key.return) {
          setModelsView({ kind: "busy", message: `Previewing the ${subagent} model for ${agent}...` });
          void actions.previewModel(subagent, agent, text).then(
            (preview) => setModelsView({ kind: "preview", preview, typed: text }),
            (error: unknown) => setModelsView({ kind: "result", subagent, agent, outcome: failed(error) }),
          );
        } else if (key.backspace || key.delete) editText({ erase: true });
        else if (!key.ctrl && !key.meta && printable(input)) editText({ typed: printable(input) });
        return true;
      }
      case "preview": {
        const { preview, typed } = modelsView;
        if (input === "y" && preview.changed && preview.outcome.code === 0) {
          const { subagent, agent } = preview;
          setModelsView({ kind: "busy", message: `Saving the ${subagent} model for ${agent} in harness.json...` });
          void actions
            .saveModel(subagent, agent, typed)
            .catch(failed)
            .then((outcome) => {
              afterWrite();
              setModelsView({ kind: "result", subagent, agent, outcome });
            });
        } else back("Cancelled; nothing changed.");
        return true;
      }
      case "result":
        if (input === "s" && modelsView.outcome.code === 0) {
          back();
          setScreen("agents");
          previewAction(modelsView.agent, "sync");
        } else back();
        return true;
    }
  };

  // The row of the Models table, kept inside it however a reload changed its length.
  const rowCount = models?.value?.subagents.length ?? 0;
  const row = Math.min(modelRow, Math.max(0, rowCount - 1));

  useInput((input, key) => {
    const view = liveView.current;
    // A preview runs only on y; every other key cancels it, writing nothing.
    if (view.kind === "preview") {
      if (input === "y" && view.outcome.code === 0) {
        const { agent, action } = view;
        setView({ kind: "busy", message: `Running factory setup ${action} --agent ${agent}...` });
        void actions
          .run(agent, action)
          .catch(failed)
          .then(async (outcome) => {
            afterWrite();
            try {
              await reloadAgents();
            } finally {
              setView({ kind: "result", agent, action, outcome });
            }
          });
      } else {
        setView({ kind: "list", notice: "Cancelled; nothing changed." });
      }
      return;
    }
    if (view.kind === "result") {
      setView({ kind: "list" });
      return;
    }
    if (view.kind === "busy") return;
    if (view.kind === "actions") {
      const step = stepForKey(input, key);
      if (step) setView({ ...view, index: moveSelection(view.index, step, view.actions.length) });
      else if (key.return) previewAction(view.agent, view.actions[view.index]!);
      else if (key.escape || input === "q") setView({ kind: "list" });
      return;
    }
    if (screen === "models" && modelsKeys(input, key)) return;

    if (input === "q" || key.escape) return quit();
    if (key.tab) return setScreen(nextScreen(screen, key.shift));
    const chosen = screenForKey(input);
    if (chosen) return setScreen(chosen);

    if (screen === "agents" && agents) {
      const step = stepForKey(input, key);
      if (step) setSelected(moveSelection(selected, step, agents.length));
      else if (key.return) {
        const agent = agents[selected]!;
        setView({ kind: "actions", agent: agent.agent, actions: agentActions(agent.installed), index: 0 });
      }
    } else if (screen === "models" && models?.value) {
      const table = models.value;
      const step = stepForKey(input, key);
      const columnStep = columnStepForKey(input, key);
      if (step) setModelRow(moveSelection(row, step, table.subagents.length));
      else if (columnStep) setModelColumn((column) => moveSelection(column, columnStep, table.agents.length));
      else if (key.return) {
        const entry = table.subagents[row];
        const agent = table.agents[modelColumn];
        if (entry && agent) {
          const current = entry.models[agent];
          setModelsView({ kind: "edit", subagent: entry.name, agent, current, text: current ?? "", selected: current !== undefined });
        }
      } else if (input === "p") {
        setRoles(undefined);
        setModelsView({ kind: "roles" });
      }
    } else if (screen === "health" && input === "r") {
      setHealth(undefined);
    }
  });

  const current = SCREENS.find((s) => s.id === screen)!;
  return (
    <Box flexDirection="column">
      <Tabs current={screen} />
      <Box marginTop={1} flexDirection="column">
        {screen === "agents" ? (
          <AgentsScreen agents={agents} settings={settings} selected={selected} view={view} error={agentsError} maxLines={outputBudget(rows, RESERVED_ROWS.agents)} />
        ) : screen === "models" ? (
          <ModelsScreen
            table={models}
            roles={roles}
            selected={row}
            column={modelColumn}
            view={modelsView}
            maxLines={outputBudget(rows, RESERVED_ROWS.models)}
          />
        ) : screen === "health" ? (
          <HealthScreen health={health} maxLines={outputBudget(rows, RESERVED_ROWS.health)} />
        ) : (
          <ComingSoonScreen label={current.label} />
        )}
      </Box>
    </Box>
  );
}
