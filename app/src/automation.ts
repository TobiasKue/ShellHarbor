// Ticket automation in the web view: shows ready tickets and runs (every window, from the
// backend's memory) and drives the runs (only the leading window): polls the recipes' JQL, starts
// runs (worktree from the backend, terminal and agent here), hands the agent's questions to Jira
// and answers back, and finishes a run once the agent is idle with commits ahead of its base.
// The recipe comes from the repository: nothing is polled or started before the user trusted it
// (`confirmRecipeTrust`; enforced by the backend, `src-tauri/src/trust.rs`).
// See `src-tauri/src/integrations/automation_run.rs`.

import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { api, errorText } from "./api";
import { notifyForge } from "./notify";
import {
  agentCommand,
  answerReady,
  autoStarts,
  hasSlot,
  watchAgent,
  type Answer,
  type AppSettings,
  type CheckResult,
  type Overview,
  type ProjectAutomation,
  type Recipe,
  type RecipeView,
  type Run,
  type SettingsView,
  type StartPlan,
} from "./lib/automation";
import { runTarget } from "./lib/notifyTarget";
import { pasteBytes } from "./lib/pullRequest";
import { newSession, refreshWorktrees, renameSession, showError, showInfo, useStore } from "./store";
import { peekTerm } from "./terminals";
import { askTrust } from "./trustPrompt";
import { isLeader } from "./windows";
import { t } from "./i18n";

export const automationApi = {
  settings: () => invoke<SettingsView>("automation_settings"),
  saveSettings: (settings: AppSettings) => invoke<SettingsView>("automation_save_settings", { settings }),
  recipe: (project: string) => invoke<RecipeView>("automation_recipe", { project }),
  saveRecipe: (project: string, recipe: Recipe | null) =>
    invoke<RecipeView>("automation_save_recipe", { project, recipe }),
  overview: () => invoke<Overview>("automation_overview"),
  poll: (project: string) => invoke<ProjectAutomation>("automation_poll", { project }),
  trust: (project: string, hash: string) => invoke<RecipeView>("automation_trust", { project, hash }),
  /** `auto`: started without a click (refused for held tickets and in click mode). */
  start: (project: string, key: string, auto: boolean) => invoke<StartPlan>("automation_start", { project, key, auto }),
  attach: (key: string, session: number) => invoke<Run>("automation_attach", { key, session }),
  dismiss: (key: string) => invoke<void>("automation_dismiss", { key }),
  check: (key: string) => invoke<CheckResult>("automation_check", { key }),
  finish: (key: string) => invoke<Run>("automation_finish", { key }),
  delivered: (key: string, upTo: number) => invoke<Run>("automation_delivered", { key, upTo }),
};

interface AutomationState {
  overview: Overview;
  /** Keys being started (buttons show it). */
  starting: string[];
  /** Project path of the open recipe dialog. */
  dialog: string | null;
}

export const useAutomation = create<AutomationState>(() => ({
  overview: { projects: [], runs: [] },
  starting: [],
  dialog: null,
}));

export function openAutomationDialog(projectPath: string) {
  useAutomation.setState({ dialog: projectPath });
}

export const runOf = (s: AutomationState, worktree: string) => s.overview.runs.find((r) => r.worktree === worktree);
export const projectAutomation = (s: AutomationState, project: string) =>
  s.overview.projects.find((p) => p.project === project);

const OVERVIEW_MS = 5_000;
const POLL_MS = 120_000;
const CHECK_MS = 15_000;
/** The agent must stay idle this long before a run counts as finished. */
const QUIET_MS = 20_000;

export async function reloadAutomation() {
  try {
    const overview = await automationApi.overview();
    useAutomation.setState({ overview });
  } catch {
    /* backend busy; next tick */
  }
}

const lastPoll = new Map<string, number>();
const seenWorking = new Map<string, boolean>();
const idleSince = new Map<string, number>();
let checking = false;

/** Asks Jira for the tickets of enabled recipes (leader only), then starts automatic ones. */
async function pollProjects(force = false) {
  const { overview } = useAutomation.getState();
  for (const p of overview.projects) {
    if (!p.enabled || !p.trusted) continue;
    if (!force && Date.now() - (lastPoll.get(p.project) ?? 0) < POLL_MS) continue;
    lastPoll.set(p.project, Date.now());
    try {
      await automationApi.poll(p.project);
    } catch {
      /* shown as pollError from the next overview */
    }
  }
  await reloadAutomation();
  const s = useAutomation.getState();
  for (const p of s.overview.projects)
    for (const key of autoStarts(p, s.overview.runs, new Set(s.starting))) await startRun(p.project, key, true);
}

/** Writes text into a terminal and presses Enter (answers for the agent). */
async function sendToSession(id: number, text: string) {
  const bracketed = peekTerm(id)?.term.modes.bracketedPasteMode ?? true;
  await api.writeSession(id, pasteBytes(text, bracketed));
  // Let the program take the paste before Enter.
  await new Promise((r) => window.setTimeout(r, 300));
  await api.writeSession(id, "\r");
}

/** Writes text into a terminal without Enter: the user reads it and sends it. */
async function insertIntoSession(id: number, text: string) {
  const bracketed = peekTerm(id)?.term.modes.bracketedPasteMode ?? true;
  await api.writeSession(id, pasteBytes(text, bracketed));
}

/** Answers already announced as waiting (`key:id`), so the notice comes once. */
const pendingNoticed = new Set<string>();

/**
 * Hands Jira answers to the run's agent, only while it runs and waits for input. Answers of
 * authors the label rule allows are sent with Enter, others only inserted. Until delivered they
 * stay pending (the backend reads them again); a notice says why.
 */
async function deliverAnswers(run: Run, answers: Answer[]) {
  const s = useStore.getState();
  const session = run.session;
  const ready = session !== null && answerReady(s.agents[session], !!s.sessions[session]?.alive, run.agent);
  if (!ready) {
    const fresh = answers.filter((a) => !pendingNoticed.has(`${run.key}:${a.id}`));
    if (fresh.length) {
      fresh.forEach((a) => pendingNoticed.add(`${run.key}:${a.id}`));
      showInfo(t("auto.answerPending", { key: run.key, count: fresh.length }));
    }
    return;
  }
  for (const a of answers) {
    if (a.send) await sendToSession(session, a.text);
    else await insertIntoSession(session, a.text);
    pendingNoticed.delete(`${run.key}:${a.id}`);
  }
  await automationApi.delivered(run.key, Math.max(...answers.map((a) => a.id)));
  seenWorking.delete(run.key);
  const inserted = answers.filter((a) => !a.send);
  if (inserted.length)
    showInfo(t("auto.answerInserted", { key: run.key, name: inserted.map((a) => a.author || "?").join(", ") }));
}

/** Questions to Jira, answers into the session, time limit, finished runs (leader only). */
async function checkRuns() {
  if (checking) return;
  checking = true;
  try {
    for (const run of useAutomation.getState().overview.runs) {
      if (run.state === "done") continue;
      try {
        const res = await automationApi.check(run.key);
        if (res.posted) notify(run, t("auto.notifyQuestions", { key: run.key }));
        if (res.timeLimit) notify(run, t("auto.notifyTimeLimit", { key: run.key }));
        const session = res.run.session;
        if (res.answers.length) await deliverAnswers(res.run, res.answers);
        if (res.run.state === "running" && session !== null) await maybeFinish(res.run, session);
      } catch {
        /* network or Jira: try again next round */
      }
    }
  } finally {
    checking = false;
  }
  await reloadAutomation();
}

async function maybeFinish(run: Run, session: number) {
  const s = useStore.getState();
  const x = s.sessions[session];
  const status = s.agents[session] ?? (s.busy[session] ? fakeWorking : undefined);
  const w = watchAgent(seenWorking.get(run.key) ?? false, status, !!x?.alive);
  seenWorking.set(run.key, w.seenWorking);
  if (!w.finish) {
    idleSince.delete(run.key);
    return;
  }
  const since = idleSince.get(run.key) ?? Date.now();
  idleSince.set(run.key, since);
  if (Date.now() - since < QUIET_MS) {
    // Still counts as seen working until the quiet time is over.
    seenWorking.set(run.key, true);
    return;
  }
  idleSince.delete(run.key);
  const done = await automationApi.finish(run.key);
  if (done.state === "done") {
    notify(run, t("auto.notifyDone", { key: run.key }));
    showInfo(t("auto.done", { key: run.key, count: done.ahead }));
  }
}

/** Without an agent status (no SessionPulse), terminal output counts as working. */
const fakeWorking = {
  agent: "",
  shellPid: 0,
  sessionId: "",
  title: "",
  state: "working",
  detail: "",
  tool: null,
  activity: 0,
  turnStarted: 0,
  tasksDone: 0,
  tasksTotal: 0,
  agents: 0,
} as const;

/** A click opens the run's session, else its worktree. */
function notify(run: Run, title: string) {
  void notifyForge(
    title,
    run.summary,
    runTarget(run, (id) => id in useStore.getState().sessions),
  );
}

/** Starts a run: worktree and ticket file (backend), then a terminal with the agent. `auto`: no
 * click (the backend refuses held tickets). */
export async function startRun(projectPath: string, key: string, auto = false) {
  if (useAutomation.getState().starting.includes(key)) return;
  useAutomation.setState((s) => ({ starting: [...s.starting, key] }));
  try {
    const plan = await automationApi.start(projectPath, key, auto);
    const project = useStore.getState().projects.find((p) => p.path === projectPath);
    if (project) await refreshWorktrees(project);
    const x = await newSession(plan.run.worktree, project?.id);
    if (!x) return;
    await renameSession(x.id, key);
    await automationApi.attach(key, x.id);
    seenWorking.delete(key);
    // The shell reads the line once it is ready; CR is what the Enter key sends. The prompt is
    // quoted for the shell the new terminal runs (its foreground process).
    await api.writeSession(x.id, agentCommand(plan.run.agent, plan.prompt, x.foreground) + "\r");
    if (plan.run.warning) showInfo(t("auto.warning", { key, warning: plan.run.warning }));
  } catch (e) {
    showError(t("auto.startFailed", { key, error: errorText(e) }));
  } finally {
    useAutomation.setState((s) => ({ starting: s.starting.filter((k) => k !== key) }));
    void reloadAutomation();
  }
}

/**
 * Shows the project's recipe in full and asks to trust it, unless this version is trusted
 * already. Resolves whether it is trusted now.
 */
export async function confirmRecipeTrust(project: string): Promise<boolean> {
  try {
    const view = await automationApi.recipe(project);
    if (view.trusted) return true;
    if (!view.configured || view.error) {
      if (view.error) showError(view.error);
      return false;
    }
    const r = view.recipe;
    const ok = await askTrust({
      title: t("trust.recipeTitle"),
      intro: t("trust.recipeIntro"),
      rows: [
        [t("trust.worktreeCommand"), r.worktreeCommand || t("trust.builtinWorktree")],
        [t("trust.prompt"), r.prompt || t("trust.defaultPrompt")],
        [t("trust.jql"), view.jql],
        [t("trust.startMode"), t(`auto.startMode.${r.startMode}`)],
        [
          t("trust.labelSetBy"),
          t(`auto.labelSetBy.${r.labelSetBy}`) + (r.labelAccounts.length ? `\n${r.labelAccounts.join(", ")}` : ""),
        ],
        [t("trust.site"), r.site || t("trust.firstSite")],
        [t("trust.agent"), r.agent],
        [
          t("trust.transitions"),
          [r.transitions.start, r.transitions.question, r.transitions.review]
            .map((x, i) => `${[t("trust.onStart"), t("trust.onQuestion"), t("trust.onReview")][i]}: ${x || "–"}`)
            .join("\n"),
        ],
      ],
    });
    if (!ok) return false;
    await automationApi.trust(project, view.hash);
    await recipeChanged(project);
    return true;
  } catch (e) {
    showError(e);
    return false;
  }
}

/** Start by click: asks to trust the recipe first; respects the recipe's parallel limit. */
export async function startByClick(p: ProjectAutomation, key: string) {
  if (!p.trusted && !(await confirmRecipeTrust(p.project))) return;
  const { overview } = useAutomation.getState();
  if (!hasSlot(p, overview.runs)) {
    showInfo(t("auto.noSlot", { count: p.maxParallel }));
    return;
  }
  void startRun(p.project, key);
}

export async function dismissRun(key: string) {
  try {
    await automationApi.dismiss(key);
  } catch (e) {
    showError(e);
  }
  void reloadAutomation();
}

/** After the recipe dialog saved: read again and poll that project now. */
export async function recipeChanged(project: string) {
  lastPoll.delete(project);
  await reloadAutomation();
  if (isLeader()) void pollProjects();
}

/** Starts the automation loops; returns the stop function. */
export function startAutomation(): () => void {
  void reloadAutomation().then(() => {
    if (isLeader()) void pollProjects();
  });
  const overviewTimer = window.setInterval(() => void reloadAutomation(), OVERVIEW_MS);
  const pollTimer = window.setInterval(() => isLeader() && void pollProjects(), 10_000);
  const checkTimer = window.setInterval(() => isLeader() && void checkRuns(), CHECK_MS);
  return () => {
    window.clearInterval(overviewTimer);
    window.clearInterval(pollTimer);
    window.clearInterval(checkTimer);
  };
}

/** Poll all enabled recipes now (palette, dialog). */
export function pollNow() {
  if (isLeader()) void pollProjects(true);
}
