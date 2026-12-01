import { Box, useApp, useInput, useStdout } from "ink";
import { useCallback, useEffect, useState } from "react";
import type { AgentId } from "../harness/rules.ts";
import { moveSelection, nextScreen, outputBudget, SCREENS, screenForKey, stepForKey, terminalRows, type ScreenId } from "./navigation.ts";
import { AgentsScreen, type AgentsView } from "./screens/AgentsScreen.tsx";
import { ComingSoonScreen } from "./screens/ComingSoonScreen.tsx";
import { HealthScreen } from "./screens/HealthScreen.tsx";
import { Tabs } from "./screens/Tabs.tsx";
import { agentActions, type AgentAction, type AgentStatus, type Outcome, type Settings, type TuiActions } from "./state.ts";

export interface ConfigAppProps {
  actions: TuiActions;
  /** Called once when the user quits, before Ink exits. */
  onQuit?: () => void;
}

/** The rows each screen keeps for its own text around a long output (tabs, lists, titles and the prompt). */
const RESERVED_ROWS = { agents: 14, health: 6 } as const;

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
  const [view, setView] = useState<AgentsView>({ kind: "list" });
  const [health, setHealth] = useState<Outcome>();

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

  useInput((input, key) => {
    // A preview runs only on y; every other key cancels it, writing nothing.
    if (view.kind === "preview") {
      if (input === "y" && view.outcome.code === 0) {
        const { agent, action } = view;
        setView({ kind: "busy", message: `Running factory setup ${action} --agent ${agent}...` });
        void actions
          .run(agent, action)
          .catch(failed)
          .then(async (outcome) => {
            // After a real write the doctor is read again the next time Health shows.
            setHealth(undefined);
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
        ) : screen === "health" ? (
          <HealthScreen health={health} maxLines={outputBudget(rows, RESERVED_ROWS.health)} />
        ) : (
          <ComingSoonScreen label={current.label} />
        )}
      </Box>
    </Box>
  );
}
