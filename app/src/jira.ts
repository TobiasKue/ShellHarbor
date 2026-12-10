// Jira Cloud (opt-in): configured sites, the ticket of each worktree's branch (polled gently like
// the Gitea state in `integrations.ts`: every minute for worktrees of expanded projects, on window
// focus, backed off on errors), the status menu of the ticket chip and "new worktree from ticket".
// Nothing is polled while no site with a token is configured; branch names without a key-like
// part never reach the network (see `src-tauri/src/integrations/jira.rs`).

import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import type React from "react";
import { create } from "zustand";
import { errorText } from "./api";
import { openMenu, type MenuItem } from "./ContextMenu";
import { openForgePage } from "./integrations";
import { pollDelay } from "./lib/forge";
import { transitionLabel, type JiraIssue, type JiraSite, type JiraTransition, type TicketFile } from "./lib/jira";
import { allWorktrees, showError, showInfo, useStore } from "./store";
import { t } from "./i18n";

export const jiraApi = {
  sites: () => invoke<JiraSite[]>("jira_sites"),
  saveSite: (site: string, email: string, token: string | null) =>
    invoke<JiraSite>("jira_save_site", { site, email, token }),
  removeSite: (site: string) => invoke<void>("jira_remove_site", { site }),
  /** Display name of the token's user. */
  test: (site: string) => invoke<string>("jira_test", { site }),
  /** The issue the branch name refers to; null without one. */
  worktree: (branch: string, fresh: boolean) => invoke<JiraIssue | null>("jira_worktree", { branch, fresh }),
  search: (query: string) => invoke<JiraIssue[]>("jira_search", { query }),
  transitions: (site: string, key: string) => invoke<JiraTransition[]>("jira_transitions", { site, key }),
  transition: (site: string, key: string, id: string) => invoke<void>("jira_transition", { site, key, id }),
  ticketFile: (site: string, key: string, worktree: string) =>
    invoke<TicketFile>("jira_ticket_file", { site, key, worktree }),
};

interface JiraState {
  sites: JiraSite[];
  /** By worktree path; null: the branch names no issue. */
  issue: Record<string, JiraIssue | null>;
  /** Last error by worktree path (shown in the tooltip until a poll succeeds). */
  error: Record<string, string>;
  /** Project id of the open "new worktree from ticket" dialog. */
  dialog: string | null;
}

export const useJira = create<JiraState>(() => ({ sites: [], issue: {}, error: {}, dialog: null }));

/** Whether a site with a token is configured (ticket chips, search). */
export const jiraReady = (s: JiraState = useJira.getState()) => s.sites.some((x) => x.tokenSet);

const TICK_MS = 10_000;
const FOCUS_MIN_MS = 15_000;

const due = new Map<string, number>();
const lastPoll = new Map<string, number>();
const failures = new Map<string, number>();
const polledBranch = new Map<string, string>();
const inflight = new Set<string>();

/** Reads the configured sites (after start and after the dialog changed them) and polls again. */
export async function reloadJira() {
  let sites: JiraSite[] = [];
  try {
    sites = await jiraApi.sites();
  } catch {
    /* no sites */
  }
  due.clear();
  failures.clear();
  useJira.setState({ sites, issue: {}, error: {} });
  void tick();
}

function visibleWorktrees() {
  const s = useStore.getState();
  return allWorktrees(s)
    .filter((x) => !s.collapsed[x.project.id] && !x.wt.noGit && x.wt.branch)
    .map((x) => ({ path: x.wt.path, branch: x.wt.branch! }));
}

async function poll(path: string, branch: string, fresh: boolean) {
  inflight.add(path);
  polledBranch.set(path, branch);
  lastPoll.set(path, Date.now());
  try {
    const issue = await jiraApi.worktree(branch, fresh);
    failures.delete(path);
    due.set(path, Date.now() + pollDelay(0));
    useJira.setState((s) => {
      const error = { ...s.error };
      delete error[path];
      return { issue: { ...s.issue, [path]: issue }, error };
    });
  } catch (e) {
    const n = (failures.get(path) ?? 0) + 1;
    failures.set(path, n);
    due.set(path, Date.now() + pollDelay(n));
    useJira.setState((s) => ({ error: { ...s.error, [path]: errorText(e) } }));
  } finally {
    inflight.delete(path);
  }
}

let ticking = false;
async function tick() {
  if (ticking || !jiraReady()) return;
  ticking = true;
  try {
    for (const w of visibleWorktrees()) {
      if (inflight.has(w.path)) continue;
      const switched = polledBranch.has(w.path) && polledBranch.get(w.path) !== w.branch;
      if (!switched && (due.get(w.path) ?? 0) > Date.now()) continue;
      await poll(w.path, w.branch, switched);
    }
  } finally {
    ticking = false;
  }
}

/** Starts polling; returns the stop function. */
export function startJiraPolling(): () => void {
  void reloadJira();
  const timer = window.setInterval(() => void tick(), TICK_MS);
  const onFocus = () => {
    const now = Date.now();
    for (const [path, at] of lastPoll)
      if (!failures.get(path) && now - at > FOCUS_MIN_MS) due.set(path, Math.min(due.get(path) ?? 0, now));
    void tick();
  };
  window.addEventListener("focus", onFocus);
  let soon = 0;
  const unsub = useStore.subscribe((s, p) => {
    if (!jiraReady() || (s.worktrees === p.worktrees && s.collapsed === p.collapsed)) return;
    window.clearTimeout(soon);
    soon = window.setTimeout(() => void tick(), 300);
  });
  return () => {
    window.clearInterval(timer);
    window.clearTimeout(soon);
    window.removeEventListener("focus", onFocus);
    unsub();
  };
}

/** Polls one worktree now, past the backend's short cache (after a status change). */
function refresh(path: string) {
  const branch = polledBranch.get(path);
  if (branch && !inflight.has(path)) void poll(path, branch, true);
}

export function openTicket(path: string, issue: JiraIssue) {
  openForgePage(path, issue.url);
}

/** Context menu of the ticket chip: the status changes Jira offers now, each after a confirmation. */
export async function openTicketMenu(e: React.MouseEvent, path: string, issue: JiraIssue) {
  e.preventDefault();
  e.stopPropagation();
  // The menu opens where the click was, once the transitions are known.
  const at = { clientX: e.clientX, clientY: e.clientY, preventDefault() {}, stopPropagation() {} };
  const items: MenuItem[] = [];
  try {
    const list = await jiraApi.transitions(issue.site, issue.key);
    for (const tr of list)
      items.push({
        label: t("jira.moveTo", { status: transitionLabel(tr) }),
        run: () => void moveTicket(path, issue, tr),
      });
    if (!list.length) items.push({ label: t("jira.noTransitions"), run: () => {}, disabled: true });
  } catch (err) {
    items.push({ label: t("jira.transitionsFailed", { error: errorText(err) }), run: () => {}, disabled: true });
  }
  items.push({ label: t("jira.openIssue"), run: () => openTicket(path, issue) });
  openMenu(at as unknown as React.MouseEvent, items);
}

async function moveTicket(path: string, issue: JiraIssue, tr: JiraTransition) {
  const ok = await ask(t("jira.moveConfirm", { key: issue.key, status: tr.to }), {
    title: issue.key,
    kind: "info",
    okLabel: t("jira.moveTo", { status: tr.to }),
    cancelLabel: t("common.cancel"),
  });
  if (!ok) return;
  try {
    await jiraApi.transition(issue.site, issue.key, tr.id);
    showInfo(t("jira.moved", { key: issue.key, status: tr.to }));
    refresh(path);
  } catch (err) {
    showError(err);
  }
}
