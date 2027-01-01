import type { Plan, PlanRecord, Platform } from "../domain/plan.ts";
import type { DeliveryInput } from "../domain/delivery.ts";
import type { AdviceDecision, PhaseRunState } from "../domain/phases.ts";
import type { BuildReport, DiffSummary, Lesson, ReviewLens, ReviewVerdict, Spec, Task, TaskOutcome } from "../domain/types.ts";

/** Result of an agent call: the typed output plus what it cost. */
export interface AgentResult<T> {
  output: T;
  costUsd: number;
  model: string;
}

/** An agent call that failed after spending money; the cost still counts against the budget. */
export class AgentFailure extends Error {
  constructor(
    message: string,
    readonly costUsd: number,
  ) {
    super(message);
    this.name = "AgentFailure";
  }
}

/** The phases file stayed locked by another process for the whole wait; the update was not made. */
export class LockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockTimeoutError";
  }
}

export interface TaskSource {
  get(externalId: number): Promise<Task>;
  /** Open tasks that are ready for the factory and not yet picked up. */
  listPending(): Promise<Task[]>;
  markStatus(task: Task, status: "in-progress" | "pr-opened" | "failed"): Promise<void>;
  comment(task: Task, body: string): Promise<void>;
}

export interface Workspace {
  path: string;
  branch: string;
  baseRef: string;
}

export interface ReviewCopy {
  ws: Workspace;
  remove(): Promise<void>;
}

export interface WorkspaceManager {
  create(task: Task): Promise<Workspace>;
  writeFile(ws: Workspace, relativePath: string, content: string): Promise<void>;
  /** Stages and commits everything; returns false when there was nothing to commit. */
  commitAll(ws: Workspace, message: string): Promise<boolean>;
  diff(ws: Workspace): Promise<{ summary: DiffSummary; patch: string }>;
  /** The committed files for the reviewers to read, without the content of sensitive files. The caller removes it. */
  reviewCopy(ws: Workspace): Promise<ReviewCopy>;
  push(ws: Workspace): Promise<void>;
  /** The commit at the workspace head. */
  headCommit(ws: Workspace): Promise<string>;
}

export interface CheckResult {
  passed: boolean;
  output: string;
}

export interface CheckRunner {
  run(ws: Workspace): Promise<CheckResult>;
}

export interface SpecWriter {
  /** `lessons` are technical lessons from other projects that look relevant to this task. */
  write(task: Task, ws: Workspace, lessons?: Lesson[]): Promise<AgentResult<Spec>>;
}

export interface Builder {
  build(
    input: { task: Task; spec: Spec; feedback: string[]; round: number; lessons?: Lesson[] },
    ws: Workspace,
  ): Promise<AgentResult<BuildReport>>;
}

/** Turns what went wrong during a task into generic, reusable technical lessons (never about what the app does). */
export interface LessonWriter {
  write(input: { task: Task; spec: Spec; failures: string[]; stack: string }): Promise<AgentResult<{ lessons: Omit<Lesson, "source" | "createdAt">[] }>>;
}

export interface Reviewer {
  readonly lens: ReviewLens;
  review(input: { task: Task; spec: Spec; patch: string }, ws: Workspace): Promise<AgentResult<ReviewVerdict>>;
}

export interface PullRequestInput {
  title: string;
  body: string;
  labels: string[];
  draft: boolean;
}

export interface PullRequestPublisher {
  open(ws: Workspace, input: PullRequestInput): Promise<string>;
}

export interface AuditEvent {
  taskId: string;
  step: string;
  outcome: "ok" | "error" | "info";
  model?: string;
  costUsd?: number;
  detail?: unknown;
}

export interface RecallQuery {
  text: string;
  stack: string;
  limit: number;
}

/** Global technical memory shared by every project. */
export interface Memory {
  save(lesson: Lesson): Promise<void>;
  recall(query: RecallQuery): Promise<Lesson[]>;
}

export interface AuditLog {
  record(event: AuditEvent): Promise<void>;
}

/** Proposes and revises an app plan from a free-text idea; the stack is the planner's choice, never the user's. */
export interface Planner {
  propose(input: { idea: string; platform: Platform; lessons: Lesson[] }): Promise<AgentResult<Plan>>;
  revise(input: { idea: string; platform: Platform; current: Plan; feedback: string; history: string[]; lessons: Lesson[] }): Promise<AgentResult<Plan>>;
}

/** Persists every plan record with all its versions. */
export interface PlanStore {
  save(record: PlanRecord): Promise<void>;
  load(id: string): Promise<PlanRecord | undefined>;
  list(): Promise<PlanRecord[]>;
}

/** A pull request as the owner reviews it in the panel. */
export interface PullRequestView {
  url: string;
  title: string;
  state: string;
  body: string;
  /** The current head commit; when it is not the reviewed one, a merge decision is refused. */
  headSha: string;
  additions: number;
  deletions: number;
  files: { path: string; additions: number; deletions: number }[];
  diff: string;
  /** Whether `diff` was cut to a fixed size. */
  diffTruncated: boolean;
}

/** Reads a pull request for the owner; read-only. */
export interface PullRequestReader {
  read(prUrl: string): Promise<PullRequestView>;
}

/** Merges a pull request. Called only after the code policy (`mergeDecision`) allowed it, or on the owner's decision. */
export interface Merger {
  /** Merges only if the PR head is still `headSha`, the commit that was reviewed; a later push makes it fail. */
  merge(prUrl: string, headSha: string): Promise<void>;
  /** Closes a pull request with a comment, leaving its branch alone. Optional: a merger without it closes nothing. */
  close?(prUrl: string, comment: string): Promise<void>;
}

/** Persists where the phase run is, per project repo. */
export interface PhaseStateStore {
  load(repoPath: string): Promise<PhaseRunState | undefined>;
  save(repoPath: string, state: PhaseRunState): Promise<void>;
  /**
   * Read-modify-write that no other writer can interleave with; `change` returning undefined saves nothing. Returns the
   * state after it. Stores without it are updated with load then save.
   */
  update?(repoPath: string, change: (state: PhaseRunState | undefined) => PhaseRunState | undefined | Promise<PhaseRunState | undefined>): Promise<PhaseRunState | undefined>;
}

/** Runs one phase through the factory pipeline (spec, build, checks, reviews, approval, risk gate, PR). */
export interface PhaseTaskRunner {
  /** `answer`: the owner's answer to why the last run of this phase stopped, and those causes. */
  run(phase: { id: string; title: string; goal: string; tasks: string[]; answer?: { text: string; reasons: string[] } }): Promise<TaskOutcome>;
}

/**
 * Turns the causes that stopped a phase into advice for the owner: the decisions to make, 2 to 4 options each with
 * tradeoffs, and a recommendation, written in the language of the idea. One bounded call with a cost cap.
 */
export interface PhaseAdvisor {
  advise(input: {
    idea: string;
    phase: { id: string; title: string; goal: string; tasks: string[] };
    reasons: string[];
    /** What the owner has written so far, when they ask again from the panel. */
    draft?: string;
  }): Promise<AgentResult<{ decisions: AdviceDecision[] }>>;
}

/** The new project's folder on disk. Paths given to `write` are relative to `dir` and never leave it. */
export interface ProjectFiles {
  exists(dir: string): Promise<boolean>;
  /** True only for an existing folder with nothing in it. */
  isEmptyDir(dir: string): Promise<boolean>;
  write(dir: string, relativePath: string, content: string): Promise<void>;
}

export interface GitRepo {
  init(dir: string, branch: string): Promise<void>;
  /** Stages everything and makes one commit. */
  commitAll(dir: string, message: string): Promise<void>;
}

/** Creates the PRIVATE remote repository for a local folder and pushes its first commit, in one call. */
export interface RepoHost {
  createPrivate(input: { owner?: string; name: string; dir: string }): Promise<{ url: string }>;
}

/** The project registry (`ProjectRegistry` satisfies it). */
export interface ProjectCatalog {
  add(input: { name: string; repoPath: string; configPath: string }): Promise<unknown>;
  /** The registered project with this name, if any. */
  find(name: string): Promise<{ repoPath: string } | undefined>;
}

/** Renders the project's `.factory/project.json` from the files already written in `dir`; `delivery` is the approved plan's proposal, written as the `delivery` key. */
export interface ProjectConfigBuilder {
  render(dir: string, githubRepo: string, delivery?: DeliveryInput): string;
}

export interface CommandExecution {
  /** Null when the process was stopped (timeout, or after `expectOutput` matched). */
  code: number | null;
  output: string;
  timedOut: boolean;
  /** Set only when `expectOutput` was given: whether the output matched before the process ended or timed out. */
  matched?: boolean;
}

/** Runs one shell command to completion, or until its output matches, stopping the whole process tree after that. */
export interface CommandExecutor {
  run(command: string, cwd: string, opts: { timeoutMs: number; expectOutput?: RegExp }): Promise<CommandExecution>;
}

export interface FileProbe {
  exists(path: string): Promise<boolean>;
  /** The file's text, or undefined when it does not exist. */
  read(path: string): Promise<string | undefined>;
}

export type BuildStep = "starting" | "creating" | "building-phases" | "done" | "failed" | "waiting-human";

/** Where an app build (create the project, then build its phases) stands; one record per plan. */
export interface BuildStatus {
  status: BuildStep;
  project?: string;
  dir?: string;
  repoUrl?: string;
  error?: string;
  /** The process that builds; a running step whose process is gone is stale. */
  pid?: number;
  startedAt: string;
  updatedAt: string;
}

/** The build progress of a plan, kept next to the plan so the panel can show it while another process builds. */
export interface BuildStatusStore {
  load(planId: string): Promise<BuildStatus | undefined>;
  save(planId: string, status: BuildStatus): Promise<void>;
}
