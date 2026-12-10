// Ticket automation: types (see `src-tauri/src/integrations/automation*.rs`) and pure helpers for
// the engine in `automation.ts` and the recipe dialog. No I/O here.

import type { AgentStatus } from "../api";

export type LabelSetBy = "self" | "accounts" | "anyone";
export type StartMode = "click" | "automatic";
export type AutoAgent = "claude" | "codex";
export type EndAction = "offerPr" | "nothing";

export interface AnswerLabels {
  developer: string;
  requester: string;
}

/** `automation` in `.shellharbor/project.json`. */
export interface Recipe {
  enabled: boolean;
  site: string;
  jql: string;
  label: string;
  labelSetBy: LabelSetBy;
  labelAccounts: string[];
  startMode: StartMode;
  agent: AutoAgent;
  prompt: string;
  branch: string;
  worktreeCommand: string;
  questionsFile: string;
  answerLabels: AnswerLabels;
  questionRoute: "jiraComment";
  transitions: { start: string; question: string; review: string };
  maxParallel: number;
  timeLimitMinutes: number;
  endAction: EndAction;
}

export interface RecipeView {
  recipe: Recipe;
  configured: boolean;
  error: string | null;
  jql: string;
  defaultPrompt: string;
}

export interface AppSettings {
  defaultPrompt: string;
  answerLabels: AnswerLabels;
}

export interface SettingsView {
  settings: AppSettings;
  builtinPrompt: string;
  builtinLabels: AnswerLabels;
}

export type RunState = "running" | "question" | "done";

export interface Run {
  project: string;
  site: string;
  key: string;
  summary: string;
  url: string;
  branch: string;
  base: string | null;
  worktree: string;
  ticketFile: string;
  questionsFile: string;
  agent: AutoAgent;
  session: number | null;
  state: RunState;
  startedAt: number;
  questionsSeen: string | null;
  ownComments: string[];
  lastComment: number;
  timeNoted: boolean;
  ahead: number;
  warning: string | null;
}

export interface ReadyTicket {
  site: string;
  key: string;
  summary: string;
  url: string;
  status: string;
  labeledBy: string | null;
}

export interface ProjectAutomation {
  project: string;
  enabled: boolean;
  startMode: StartMode;
  maxParallel: number;
  timeLimitMinutes: number;
  endAction: EndAction;
  recipeError: string | null;
  ready: ReadyTicket[];
  skipped: { key: string; reason: string }[];
  pollError: string | null;
  polledAt: number;
}

export interface Overview {
  projects: ProjectAutomation[];
  runs: Run[];
}

export interface StartPlan {
  run: Run;
  prompt: string;
}

export interface CheckResult {
  run: Run;
  posted: boolean;
  answers: string[];
  timeLimit: boolean;
}

/** Runs of a project that hold a slot (not yet done). */
export function activeRuns(runs: Run[], project: string): Run[] {
  return runs.filter((r) => r.project === project && r.state !== "done");
}

/** Tickets an automatic recipe starts now: the first ready ones, up to the free slots. */
export function autoStarts(p: ProjectAutomation, runs: Run[], starting: Set<string>): string[] {
  if (!p.enabled || p.startMode !== "automatic") return [];
  const free = p.maxParallel - activeRuns(runs, p.project).length - starting.size;
  return p.ready
    .filter((t) => !starting.has(t.key))
    .slice(0, Math.max(0, free))
    .map((t) => t.key);
}

/** Whether another run may start in the project (click mode counts the same slots). */
export function hasSlot(p: ProjectAutomation, runs: Run[]): boolean {
  return activeRuns(runs, p.project).length < p.maxParallel;
}

/**
 * Text of a prompt as one shell argument. Control characters (other than line breaks) are
 * dropped: the summary comes from the ticket. POSIX: single quotes (a newline inside them is
 * kept); PowerShell: single quotes with `''`, line breaks as spaces.
 */
export function quotePrompt(prompt: string, windows: boolean): string {
  const clean = prompt.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  if (windows) return `'${clean.replace(/\n+/g, " ").replace(/'/g, "''")}'`;
  return `'${clean.replace(/'/g, `'\\''`)}'`;
}

/** The command line that starts the agent with the prompt (typed into the new terminal). */
export function agentCommand(agent: AutoAgent, prompt: string, windows: boolean): string {
  return `${agent} ${quotePrompt(prompt, windows)}`;
}

/** Tracks one run's agent: `finish` once it was seen working and has become idle again. */
export function watchAgent(
  seenWorking: boolean,
  status: AgentStatus | undefined,
  alive: boolean,
): { seenWorking: boolean; finish: boolean } {
  const working = status?.state === "working" || status?.state === "waiting";
  const seen = seenWorking || working;
  const idle = !alive || !status || status.state === "idle" || status.state === "done" || status.state === "ended";
  return { seenWorking: seen && !idle, finish: seen && idle };
}

/** Minutes since the run started (for the chip's tooltip). */
export function runMinutes(run: Run, nowSeconds: number): number {
  return Math.max(0, Math.floor((nowSeconds - run.startedAt) / 60));
}

/** The recipe as the dialog edits it: lists and numbers as text. */
export interface RecipeForm extends Omit<Recipe, "labelAccounts" | "maxParallel" | "timeLimitMinutes"> {
  labelAccounts: string;
  maxParallel: string;
  timeLimitMinutes: string;
}

export function toForm(r: Recipe): RecipeForm {
  return {
    ...r,
    labelAccounts: r.labelAccounts.join(", "),
    maxParallel: String(r.maxParallel),
    timeLimitMinutes: String(r.timeLimitMinutes),
  };
}

const wholeNumber = (s: string, fallback: number) => {
  const n = Number(s.trim());
  return s.trim() && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

export function fromForm(f: RecipeForm): Recipe {
  return {
    ...f,
    labelAccounts: f.labelAccounts
      .split(/[\s,;]+/)
      .map((a) => a.trim())
      .filter(Boolean),
    maxParallel: wholeNumber(f.maxParallel, 2),
    timeLimitMinutes: wholeNumber(f.timeLimitMinutes, 0),
  };
}
