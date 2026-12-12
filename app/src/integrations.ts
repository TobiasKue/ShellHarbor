// Opt-in integrations: the configured Gitea hosts and, per worktree, the pull request and CI
// state of its branch. Polled gently (every minute for worktrees of expanded projects, on window
// focus, soon after a push or fetch shows up in the git status), backed off on errors, never
// awaited by the UI. Nothing is polled while no host is configured.

import { create } from "zustand";
import { api, errorText, type ForgeInfo, type GiteaHost } from "./api";
import { forgeEvents, pollDelay, pushOrFetchSeen, type ForgeEvent } from "./lib/forge";
import { notifyForge } from "./notify";
import { openWebPage } from "./layout";
import { allWorktrees, findWorktree, selectWorktree, useStore } from "./store";
import { t } from "./i18n";

interface ForgeState {
  hosts: GiteaHost[];
  /** By worktree path; null: its origin is on no configured host. */
  info: Record<string, ForgeInfo | null>;
  /** Last error by worktree path (shown in the tooltip until a poll succeeds). */
  error: Record<string, string>;
}

export const useForge = create<ForgeState>(() => ({ hosts: [], info: {}, error: {} }));

/** Poll interval check; each worktree has its own due time. */
const TICK_MS = 10_000;
/** Focus re-polls only worktrees not polled within this time. */
const FOCUS_MIN_MS = 15_000;

const due = new Map<string, number>();
const lastPoll = new Map<string, number>();
const failures = new Map<string, number>();
const polledBranch = new Map<string, string>();
const fresh = new Set<string>();
const inflight = new Set<string>();

/** Reads the configured hosts (after start and after the dialog changed them) and polls again. */
export async function reloadIntegrations() {
  let hosts: GiteaHost[] = [];
  try {
    hosts = (await api.integrationsList()).gitea;
  } catch {
    /* no hosts */
  }
  due.clear();
  failures.clear();
  useForge.setState({ hosts, info: {}, error: {} });
  void tick();
}

function visibleWorktrees() {
  const s = useStore.getState();
  return allWorktrees(s)
    .filter((x) => !s.collapsed[x.project.id] && !x.wt.noGit && x.wt.branch)
    .map((x) => ({ path: x.wt.path, branch: x.wt.branch!, label: `${x.project.name} / ${x.wt.branch}` }));
}

function notify(path: string, label: string, info: ForgeInfo, ev: ForgeEvent) {
  const title =
    ev.kind === "ciFailed"
      ? `${label}: ${t("notify.ciFailed")}`
      : `${label}: ${t(ev.kind === "changesRequested" ? "notify.changesRequested" : "notify.newReview", { number: ev.number })}`;
  void notifyForge(title, info.pr?.title ?? info.repo, { kind: "worktree", path });
}

async function poll(path: string, branch: string, label: string, force: boolean) {
  inflight.add(path);
  polledBranch.set(path, branch);
  lastPoll.set(path, Date.now());
  try {
    const info = await api.giteaWorktree(path, branch, force);
    const prev = useForge.getState().info[path];
    if (info) for (const ev of forgeEvents(prev, info)) notify(path, label, info, ev);
    failures.delete(path);
    due.set(path, Date.now() + pollDelay(0));
    useForge.setState((s) => {
      const error = { ...s.error };
      delete error[path];
      return { info: { ...s.info, [path]: info }, error };
    });
  } catch (e) {
    const n = (failures.get(path) ?? 0) + 1;
    failures.set(path, n);
    due.set(path, Date.now() + pollDelay(n));
    useForge.setState((s) => ({ error: { ...s.error, [path]: errorText(e) } }));
  } finally {
    inflight.delete(path);
  }
}

let ticking = false;
async function tick() {
  if (ticking || !useForge.getState().hosts.length) return;
  ticking = true;
  try {
    for (const w of visibleWorktrees()) {
      if (inflight.has(w.path)) continue;
      const switched = polledBranch.has(w.path) && polledBranch.get(w.path) !== w.branch;
      if (!switched && (due.get(w.path) ?? 0) > Date.now()) continue;
      await poll(w.path, w.branch, w.label, fresh.delete(w.path) || switched);
    }
  } finally {
    ticking = false;
  }
}

/** Starts polling; returns the stop function. */
export function startForgePolling(): () => void {
  void reloadIntegrations();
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
    if (!useForge.getState().hosts.length) return;
    // Worktrees listed after start, a new worktree or an expanded project: poll without
    // waiting for the next tick.
    if (s.worktrees !== p.worktrees || s.collapsed !== p.collapsed) {
      window.clearTimeout(soon);
      soon = window.setTimeout(() => void tick(), 300);
    }
    if (s.status === p.status) return;
    let any = false;
    for (const path of Object.keys(s.status)) {
      if (!pushOrFetchSeen(p.status[path], s.status[path]) || !polledBranch.has(path)) continue;
      // CI and the pull request need a moment to notice the push.
      fresh.add(path);
      due.set(path, Date.now() + 3000);
      any = true;
    }
    if (any) {
      window.clearTimeout(soon);
      soon = window.setTimeout(() => void tick(), 3500);
    }
  });
  return () => {
    window.clearInterval(timer);
    window.clearTimeout(soon);
    window.removeEventListener("focus", onFocus);
    unsub();
  };
}

/** Polls one worktree now, past the cache (after creating its pull request). */
export async function refreshForge(path: string) {
  const x = findWorktree(path);
  if (!x?.wt.branch || inflight.has(path)) return;
  await poll(path, x.wt.branch, `${x.project.name} / ${x.wt.branch}`, true);
}

/** Opens a pull request or CI page in a browser tab of the worktree. */
export function openForgePage(root: string, url: string) {
  if (!findWorktree(root)) return;
  if (useStore.getState().selectedWorktree !== root) selectWorktree(root);
  openWebPage(root, url);
}
