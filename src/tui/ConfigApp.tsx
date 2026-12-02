import { Box, useApp, useInput, useStdout } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import { initialModel, isPaintedWrite, outputBudget, reduce, terminalRows, type Effect, type Event, type Model } from "./navigation.ts";
import { AgentsScreen } from "./screens/AgentsScreen.tsx";
import { CheckpointScreen } from "./screens/CheckpointScreen.tsx";
import { HealthScreen } from "./screens/HealthScreen.tsx";
import { ModelsScreen } from "./screens/ModelsScreen.tsx";
import { ProjectsScreen } from "./screens/ProjectsScreen.tsx";
import { Tabs } from "./screens/Tabs.tsx";
import type { Outcome, TuiActions } from "./state.ts";

export interface ConfigAppProps {
  actions: TuiActions;
  /** Called once when the user quits, before Ink exits. */
  onQuit?: () => void;
}

/** The rows each screen keeps for its own text around a long output (tabs, lists, titles and the prompt). */
const RESERVED_ROWS = { agents: 14, models: 9, health: 6, checkpoint: 14, projects: 9 } as const;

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

/** Never rejects: a read that fails becomes a message, so the screen never stays on "Reading" or "busy". */
async function reloadAgents(actions: TuiActions, dispatch: (event: Event) => void): Promise<void> {
  try {
    dispatch({ type: "agentsLoaded", overview: await actions.loadOverview() });
  } catch (error) {
    dispatch({ type: "agentsFailed", error: messageOf(error) });
  }
}

/** Runs one effect of a step; whatever it finds out comes back as an event. */
function perform(effect: Effect, actions: TuiActions, dispatch: (event: Event) => void, quit: () => void): void {
  switch (effect.kind) {
    case "quit":
      return quit();
    case "previewAgent": {
      const { agent, action } = effect;
      return void actions.preview(agent, action).then(
        (outcome) => dispatch({ type: "agentPreviewed", agent, action, outcome }),
        (error: unknown) => dispatch({ type: "agentPreviewed", agent, action, outcome: failed(error) }),
      );
    }
    case "runAgent": {
      const { agent, action } = effect;
      return void actions
        .run(agent, action)
        .catch(failed)
        .then(async (outcome) => {
          dispatch({ type: "wrote" });
          try {
            await reloadAgents(actions, dispatch);
          } finally {
            dispatch({ type: "agentFinished", agent, action, outcome });
          }
        });
    }
    case "previewModel": {
      const { subagent, agent, text } = effect;
      return void actions.previewModel(subagent, agent, text).then(
        (preview) => dispatch({ type: "modelPreviewed", preview, typed: text }),
        (error: unknown) => dispatch({ type: "modelFailed", subagent, agent, outcome: failed(error) }),
      );
    }
    case "previewCheckpoint": {
      const { choice } = effect;
      return void actions.previewCheckpoint(choice).then(
        (preview) => dispatch({ type: "checkpointPreviewed", preview }),
        (error: unknown) => dispatch({ type: "checkpointFailed", choice, outcome: failed(error) }),
      );
    }
    case "saveCheckpoint": {
      const { choice } = effect;
      return void actions
        .saveCheckpoint(choice)
        .catch(failed)
        .then((outcome) => dispatch({ type: "checkpointSaved", choice, outcome }));
    }
    case "saveModel": {
      const { subagent, agent, text, from } = effect;
      return void actions
        .saveModel(subagent, agent, text, { from })
        .catch(failed)
        .then((outcome) => dispatch({ type: "modelSaved", subagent, agent, outcome, typed: text }));
    }
  }
}

/**
 * The container of `factory config`: it holds the model, feeds it the keys and the results of its effects, and renders
 * it. All routing state lives in the model, which `dispatch` replaces synchronously (Ink hands every key of one stdin
 * chunk to the handler before it renders again), so each key acts on the result of the key before it. A writing action
 * always shows its dry run first and runs only after `y` on a prompt that has been written to the terminal.
 */
export function ConfigApp({ actions, onQuit }: ConfigAppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const rows = useRows();
  const columns = (stdout as { columns?: number }).columns || 80;
  const [model, setModel] = useState<Model>(initialModel);
  const live = useRef<Model>(initialModel);

  const dispatch = useCallback(
    function dispatch(event: Event) {
      const step = reduce(live.current, event);
      if (step.model !== live.current) {
        live.current = step.model;
        setModel(step.model);
      }
      const quit = () => {
        onQuit?.();
        exit();
      };
      for (const effect of step.effects) perform(effect, actions, dispatch, quit);
    },
    [actions, exit, onQuit],
  );

  // A committed React render is not a painted one: Ink throttles its frames (maxFps, 30 by default) before it writes
  // them. The only proof that a prompt reached the terminal is Ink writing it to stdout, so a write that carries the
  // prompt marks the preview painted, and only then does the model take a y as a confirmation.
  useEffect(() => {
    const original = stdout.write;
    const watching = function (this: unknown, ...args: Parameters<typeof original>) {
      const written = (original as (...rest: unknown[]) => boolean).apply(stdout, args);
      const text = args[0];
      if (typeof text === "string" && isPaintedWrite(text)) dispatch({ type: "painted" });
      return written;
    } as typeof original;
    stdout.write = watching;
    return () => {
      if (stdout.write === watching) stdout.write = original;
    };
  }, [stdout, dispatch]);

  useEffect(() => {
    void reloadAgents(actions, dispatch);
  }, [actions, dispatch]);

  useEffect(() => {
    if (model.screen === "health" && !model.health) void actions.loadHealth().then((health) => dispatch({ type: "healthLoaded", health }), (error: unknown) => dispatch({ type: "healthLoaded", health: failed(error) }));
  }, [model.screen, model.health, actions, dispatch]);

  useEffect(() => {
    if (model.screen === "models" && !model.models) {
      void actions.loadModels().then(
        (models) => dispatch({ type: "modelsLoaded", models }),
        (error: unknown) => dispatch({ type: "modelsLoaded", models: { error: messageOf(error) } }),
      );
    }
  }, [model.screen, model.models, actions, dispatch]);

  useEffect(() => {
    if (model.modelsView.kind === "roles" && !model.roles) {
      void actions.loadRoles().then(
        (roles) => dispatch({ type: "rolesLoaded", roles }),
        (error: unknown) => dispatch({ type: "rolesLoaded", roles: { error: messageOf(error) } }),
      );
    }
  }, [model.modelsView, model.roles, actions, dispatch]);

  useEffect(() => {
    if (model.screen === "checkpoint" && !model.checkpoint) {
      void actions.loadCheckpoint().then(
        (checkpoint) => dispatch({ type: "checkpointLoaded", checkpoint }),
        (error: unknown) => dispatch({ type: "checkpointLoaded", checkpoint: { error: messageOf(error) } }),
      );
    }
  }, [model.screen, model.checkpoint, actions, dispatch]);

  useEffect(() => {
    if (model.screen === "projects" && !model.projects) {
      void actions.loadProjects().then(
        (projects) => dispatch({ type: "projectsLoaded", projects }),
        (error: unknown) => dispatch({ type: "projectsLoaded", projects: { error: messageOf(error) } }),
      );
    }
  }, [model.screen, model.projects, actions, dispatch]);

  useInput((input, key) => dispatch({ type: "key", input, key }));

  return (
    <Box flexDirection="column">
      <Tabs current={model.screen} />
      <Box marginTop={1} flexDirection="column">
        {model.screen === "agents" ? (
          <AgentsScreen
            agents={model.agents}
            settings={model.settings}
            selected={model.selected}
            view={model.view}
            error={model.agentsError}
            maxLines={outputBudget(rows, RESERVED_ROWS.agents)}
            ignored={model.ignoredConfirm}
          />
        ) : model.screen === "models" ? (
          <ModelsScreen
            table={model.models}
            roles={model.roles}
            selected={model.modelRow}
            column={model.modelColumn}
            view={model.modelsView}
            maxLines={outputBudget(rows, RESERVED_ROWS.models)}
            ignored={model.ignoredConfirm}
          />
        ) : model.screen === "checkpoint" ? (
          <CheckpointScreen status={model.checkpoint} selected={model.checkRow} view={model.checkView} maxLines={outputBudget(rows, RESERVED_ROWS.checkpoint)} ignored={model.ignoredConfirm} />
        ) : model.screen === "projects" ? (
          <ProjectsScreen data={model.projects} selected={model.projectRow} maxLines={outputBudget(rows, RESERVED_ROWS.projects)} columns={columns} />
        ) : (
          <HealthScreen health={model.health} maxLines={outputBudget(rows, RESERVED_ROWS.health)} />
        )}
      </Box>
    </Box>
  );
}
