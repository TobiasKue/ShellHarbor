// Ticket automation: types (see `src-tauri/src/integrations/automation*.rs`) and pure helpers for
// the engine in `automation.ts` and the recipe dialog. No I/O here.

import type { AgentStatus } from "../api";
import { quoteText } from "./shellQuote";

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
  /** SHA-256 of the `automation` block, passed back to trust exactly this version. */
  hash: string;
  trusted: boolean;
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
  /** Not started automatically (dismissed, finished or failed before); a click still starts it. */
  held: "dismissed" | "finished" | "failed" | null;
}

export interface ProjectAutomation {
  project: string;
  enabled: boolean;
  startMode: StartMode;
  maxParallel: number;
  timeLimitMinutes: number;
  endAction: EndAction;
  /** The user trusted this version of the recipe; else nothing is polled or started. */
  trusted: boolean;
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

/** A Jira comment for the agent. `send`: the author is allowed by the label rule (Enter). */
export interface Answer {
  id: number;
  author: string;
  text: string;
  send: boolean;
}

export interface CheckResult {
  run: Run;
  posted: boolean;
  /** Oldest first; reported back with `automation_delivered` once handed to the agent. */
  answers: Answer[];
  timeLimit: boolean;
}

/** Runs of a project that hold a slot (not yet done). */
export function activeRuns(runs: Run[], project: string): Run[] {
  return runs.filter((r) => r.project === project && r.state !== "done");
}

/** Tickets an automatic recipe starts now: the first ready ones, up to the free slots. */
export function autoStarts(p: ProjectAutomation, runs: Run[], starting: Set<string>): string[] {
  if (!p.enabled || !p.trusted || p.startMode !== "automatic") return [];
  const free = p.maxParallel - activeRuns(runs, p.project).length - starting.size;
  return p.ready
    .filter((t) => !starting.has(t.key) && !t.held)
    .slice(0, Math.max(0, free))
    .map((t) => t.key);
}

/** Whether another run may start in the project (click mode counts the same slots). */
export function hasSlot(p: ProjectAutomation, runs: Run[]): boolean {
  return activeRuns(runs, p.project).length < p.maxParallel;
}

/**
 * Text of a prompt as one argument for the terminal's shell (`shell`: its foreground process,
 * unknown = a form literal in every shell), see `quoteText`. Line breaks stay for POSIX shells.
 */
export function quotePrompt(prompt: string, shell: string | null | undefined): string {
  return quoteText(prompt, shell, true);
}

/** The command line that starts the agent with the prompt (typed into the new terminal). */
export function agentCommand(agent: AutoAgent, prompt: string, shell: string | null | undefined): string {
  // `--` ends the options of both CLIs; a prompt starting with `-` is not passed either.
  return `${agent} -- ${quotePrompt(prompt.replace(/^[\s-]+/, ""), shell)}`;
}

/**
 * Whether an answer may be typed into the run's terminal now: the run's agent reports a status,
 * is still running and waits for input (not working, not ended, not asking for a permission).
 */
export function answerReady(status: AgentStatus | undefined, alive: boolean, agent: AutoAgent): boolean {
  if (!alive || !status || status.agent !== agent) return false;
  if (status.state === "idle") return true;
  if (status.state === "done") return status.detail !== "limit";
  return status.state === "waiting" && status.detail === "input";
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
