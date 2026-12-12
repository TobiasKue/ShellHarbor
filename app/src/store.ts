import { create } from "zustand";
import { agentDot, agentName, agentText } from "./lib/agent";
import { applyOrder, byRank } from "./lib/order";
import { nextAttention, type AttentionCandidate } from "./lib/attention";
import {
  api,
  errorText,
  type AgentStatus,
  type GitStatus,
  type Project,
  type SavedCommand,
  type SessionInfo,
  type SessionMeta,
  type Worktree,
} from "./api";
import { disposeTerm } from "./terminals";
import { askTrust } from "./trustPrompt";
import { t } from "./i18n";
import { LABEL, savedSelection, saveSelection } from "./windows";

interface Persisted {
  selectedWorktree: string | null;
  activeSession: Record<string, number>;
  collapsed: Record<string, boolean>;
  fontSize: number;
}

const STORAGE_KEY = "harbor.ui.v1";

// The selected worktree is per window (windows.ts); `harbor.ui.v1` still holds the one from
// before several windows, used by "main" until it has its own record.
function loadPersisted(): Persisted {
  const fallback: Persisted = { selectedWorktree: null, activeSession: {}, collapsed: {}, fontSize: 13 };
  let p = fallback;
  try {
    p = { ...fallback, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") };
  } catch {
    /* defaults */
  }
  const own = savedSelection();
  return { ...p, selectedWorktree: own !== undefined ? own : LABEL === "main" ? p.selectedWorktree : null };
}

export interface State extends Persisted {
  projects: Project[];
  worktrees: Record<string, Worktree[]>; // by project id
  status: Record<string, GitStatus>; // by worktree path
  sessions: Record<number, SessionInfo>;
  busy: Record<number, boolean>; // output within the last seconds
  bell: Record<number, boolean>; // bell rang while not looked at
  agents: Record<number, AgentStatus>; // coding agent (Claude Code, Codex …) in the terminal, by session id
  termTitle: Record<number, string>;
  disconnected: boolean;
  error: string | null;
  info: string | null; // short notice, hides itself
  showNewWorktree: string | null; // project id
  showCommands: string | null; // project id whose saved commands are edited
  showCleanup: string | null; // project id of the "clean up merged worktrees" dialog
  showIntegrations: boolean; // the "Integrations" dialog (Gitea hosts and tokens)
  showCreatePr: string | null; // worktree path of the "push and create pull request" dialog
  palette: "files" | "goto" | null;
  termSearch: number | null; // session with open search bar
  restorable: SavedSession[] | null; // sessions from before a daemon restart
  sessionsLoaded: boolean; // first session list arrived
}

export interface SavedSession {
  worktreePath: string;
  projectId?: string;
  title?: string;
}

export const useStore = create<State>(() => ({
  ...loadPersisted(),
  projects: [],
  worktrees: {},
  status: {},
  sessions: {},
  busy: {},
  bell: {},
  agents: {},
  termTitle: {},
  disconnected: false,
  error: null,
  info: null,
  showNewWorktree: null,
  showCommands: null,
  showCleanup: null,
  showIntegrations: false,
  showCreatePr: null,
  palette: null,
  termSearch: null,
  restorable: null,
  sessionsLoaded: false,
}));

// Remember which terminals were open, to offer them again after a reboot.
const SAVED_KEY = "harbor.sessions.v1";
let sessionsLoaded = false;
useStore.subscribe((s, p) => {
  if (!sessionsLoaded || s.sessions === p.sessions) return;
  const list: SavedSession[] = Object.values(s.sessions)
    .filter((x) => x.alive && x.meta?.worktreePath)
    .sort(bySidebarOrder)
    .map((x) => ({ worktreePath: x.meta.worktreePath!, projectId: x.meta.projectId, title: x.meta.title }));
  localStorage.setItem(SAVED_KEY, JSON.stringify(list));
});

export async function restoreSessions() {
  const list = useStore.getState().restorable ?? [];
  useStore.setState({ restorable: null });
  for (const r of list) {
    if (!findWorktree(r.worktreePath)) continue;
    const x = await newSession(r.worktreePath, r.projectId);
    if (x && r.title) await renameSession(x.id, r.title);
  }
}

const set = useStore.setState;
const get = useStore.getState;

useStore.subscribe((s, prev) => {
  if (s.selectedWorktree !== prev.selectedWorktree) saveSelection(s.selectedWorktree);
  if (s.activeSession !== prev.activeSession || s.collapsed !== prev.collapsed || s.fontSize !== prev.fontSize) {
    const p: Omit<Persisted, "selectedWorktree"> = {
      activeSession: s.activeSession,
      collapsed: s.collapsed,
      fontSize: s.fontSize,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  }
});

export function showError(e: unknown) {
  set({ error: errorText(e) });
}

let infoTimer: ReturnType<typeof setTimeout> | undefined;
/** Shows a short notice that disappears after a few seconds. */
export function showInfo(text: string) {
  clearTimeout(infoTimer);
  set({ info: text });
  infoTimer = setTimeout(() => set({ info: null }), 3000);
}

// ---------- derived helpers ----------

export function allWorktrees(s: State = get()): { project: Project; wt: Worktree }[] {
  return s.projects.flatMap((project) => worktreesOf(project, s).map((wt) => ({ project, wt })));
}

/** Worktrees of a project in sidebar order (saved order, then new ones as git lists them). */
export function worktreesOf(p: Project, s: State = get()): Worktree[] {
  return applyOrder(s.worktrees[p.id] ?? [], (wt) => wt.path, p.worktreeOrder ?? []);
}

/** Terminal order: manual position (`meta.order`) first, then creation time. */
function bySidebarOrder(a: SessionInfo, b: SessionInfo): number {
  return byRank(a.meta?.order, b.meta?.order, a.created_at - b.created_at);
}

export function findWorktree(path: string | null, s: State = get()) {
  return path ? allWorktrees(s).find((x) => x.wt.path === path) : undefined;
}

/** Pseudo worktree key for sessions outside open projects. */
export const ORPHAN = "__orphan__";

/** Key under which a session is grouped: its worktree, or ORPHAN. */
export function groupOf(x: SessionInfo, s: State = get()): string {
  const p = x.meta?.worktreePath;
  return p && findWorktree(p, s) ? p : ORPHAN;
}

/** Sessions of one worktree in sidebar order (manual, then creation time). */
export function sessionsOf(path: string, s: State = get()): SessionInfo[] {
  if (path === ORPHAN) return orphanSessions(s);
  return Object.values(s.sessions)
    .filter((x) => x.meta?.worktreePath === path)
    .sort(bySidebarOrder);
}

/** Sessions whose worktree is not part of an open project. */
export function orphanSessions(s: State = get()): SessionInfo[] {
  const known = new Set(allWorktrees(s).map((x) => x.wt.path));
  return Object.values(s.sessions)
    .filter((x) => !x.meta?.worktreePath || !known.has(x.meta.worktreePath))
    .sort(bySidebarOrder);
}

/** All sessions in sidebar order: projects, their worktrees and terminals, then the others. */
export function sessionsInSidebarOrder(s: State = get()): SessionInfo[] {
  return [...allWorktrees(s).flatMap(({ wt }) => sessionsOf(wt.path, s)), ...orphanSessions(s)];
}

/**
 * Sessions that need the user, in sidebar order: an agent waits (Claude Code, Codex …), or the
 * terminal finished/rang while unseen (`bell`). All agents share `agents`; a provider with its own
 * list would add it via `mergeCandidates` (lib/attention.ts).
 */
export function attentionCandidates(s: State = get()): AttentionCandidate[] {
  return sessionsInSidebarOrder(s).map((x) => {
    const c = s.agents[x.id];
    if (c?.state === "waiting") return { sessionId: x.id, state: "waiting", since: c.activity || undefined };
    return { sessionId: x.id, state: s.bell[x.id] ? "done" : null };
  });
}

/** ⌘J: selects the worktree and terminal of the next session that needs the user, else says so. */
export function jumpToNextAttention() {
  const s = get();
  const current = s.selectedWorktree ? s.activeSession[s.selectedWorktree] : undefined;
  const next = nextAttention(attentionCandidates(s), current);
  if (next === null) showInfo(t("app.nothingWaiting"));
  else activateSession(next);
}

export function sessionLabel(x: SessionInfo, s: State = get()): string {
  return x.meta?.title || s.agents[x.id]?.title || s.termTitle[x.id] || x.foreground || `Terminal ${x.id}`;
}

/** Status dot of a terminal; an agent status takes precedence over output activity. */
/** Dot of a session; `withBell: false` shows the state only (the sidebar marks unseen output with its own tag). */
export function sessionDot(x: SessionInfo, s: State = get(), withBell = true): { kind: string; title: string } {
  if (!x.alive) return { kind: "exited", title: t("term.exitedStatus", { code: x.exit_code ?? "?" }) };
  if (withBell && s.bell[x.id]) return { kind: "attention", title: t("term.attention") };
  const c = s.agents[x.id];
  if (c) {
    const kind = { busy: "busy", attention: "attention", done: "done", idle: "idle" }[agentDot(c)];
    return { kind, title: `${agentName(c)}: ${agentText(c)}` };
  }
  return s.busy[x.id] ? { kind: "busy", title: t("term.active") } : { kind: "idle", title: t("term.quiet") };
}

// Windows: process names without ".exe" (see harbor-protocol `process.rs`); a WSL shell shows as "wsl".
const SHELLS = new Set(["zsh", "bash", "fish", "sh", "-zsh", "-bash", "login", "pwsh", "powershell", "cmd", "wsl"]);
export function runsProgram(x: SessionInfo): boolean {
  return x.alive && !!x.foreground && !SHELLS.has(x.foreground);
}

// ---------- loading ----------

export async function loadAll() {
  try {
    const projects = await api.listProjects();
    set({ projects });
    await Promise.all(projects.map((p) => refreshWorktrees(p)));
    await refreshSessions();
    if (Object.keys(get().sessions).length === 0) {
      try {
        const saved: SavedSession[] = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "[]");
        const usable = saved.filter((r) => findWorktree(r.worktreePath));
        // Asked once, in the first window.
        if (usable.length && LABEL === "main") set({ restorable: usable });
      } catch {
        /* ignore */
      }
    }
    sessionsLoaded = true;
    set({ sessionsLoaded: true });
    const s = get();
    if (s.selectedWorktree !== ORPHAN && !findWorktree(s.selectedWorktree)) {
      set({ selectedWorktree: allWorktrees()[0]?.wt.path ?? null });
    }
  } catch (e) {
    showError(e);
  }
}

export async function refreshWorktrees(p: Project) {
  try {
    const list = await api.listWorktrees(p.path);
    set((s) => ({ worktrees: { ...s.worktrees, [p.id]: list } }));
  } catch (e) {
    showError(e);
  }
}

export async function refreshSessions() {
  const list = await api.listSessions();
  const sessions: Record<number, SessionInfo> = {};
  for (const x of list) sessions[x.id] = x;
  for (const id of Object.keys(get().sessions).map(Number)) {
    if (!sessions[id]) disposeTerm(id);
  }
  set({ sessions, disconnected: false });
}

export async function refreshStatus(paths: string[]) {
  const results = await Promise.all(
    paths.map((p) =>
      api
        .worktreeStatus(p)
        .then((st) => [p, st] as const)
        .catch(() => null),
    ),
  );
  set((s) => {
    const status = { ...s.status };
    for (const r of results) if (r) status[r[0]] = r[1];
    return { status };
  });
}

// ---------- actions ----------

export function selectWorktree(path: string) {
  set({ selectedWorktree: path });
  const active = get().activeSession[path];
  if (active !== undefined) clearBell(active);
}

export function activateSession(id: number) {
  const x = get().sessions[id];
  if (!x) return;
  if (x.meta?.minimized) void patchSessionMeta(id, { minimized: false });
  const path = groupOf(x);
  set((s) => ({ selectedWorktree: path, activeSession: { ...s.activeSession, [path]: id } }));
  clearBell(id);
}

/** Takes a session's tab away; it keeps running and opens again from the sidebar. */
export function minimizeSession(id: number) {
  const x = get().sessions[id];
  if (!x) return;
  const path = groupOf(x);
  void patchSessionMeta(id, { minimized: true });
  if (get().activeSession[path] !== id) return;
  const next = sessionsOf(path).find((y) => y.id !== id && !y.meta?.minimized);
  set((s) => {
    const activeSession = { ...s.activeSession };
    if (next) activeSession[path] = next.id;
    else delete activeSession[path];
    return { activeSession };
  });
}

export function clearBell(id: number) {
  if (get().bell[id]) set((s) => ({ bell: { ...s.bell, [id]: false } }));
}

export async function newSession(worktreePath: string, projectId?: string, order?: number) {
  try {
    const meta: SessionMeta = { worktreePath, projectId, title: "", order };
    const x = await api.createSession(worktreePath, 120, 32, meta);
    set((s) => ({ sessions: { ...s.sessions, [x.id]: x } }));
    activateSession(x.id);
    // Start state for "what did this session change?" (fails quietly outside git).
    void api
      .sessionSnapshot(worktreePath)
      .then((snapshot) => patchSessionMeta(x.id, { snapshot }))
      .catch(() => {});
    return x;
  } catch (e) {
    showError(e);
  }
}

export async function closeSession(id: number) {
  try {
    await api.killSession(id);
  } catch (e) {
    showError(e);
  }
  removeSessionLocal(id);
}

export function removeSessionLocal(id: number) {
  const x = get().sessions[id];
  if (!x) return;
  const path = groupOf(x);
  const siblings = sessionsOf(path).map((s) => s.id);
  const idx = siblings.indexOf(id);
  disposeTerm(id);
  set((s) => {
    const sessions = { ...s.sessions };
    delete sessions[id];
    const activeSession = { ...s.activeSession };
    if (activeSession[path] === id) {
      const next = siblings.filter((sid) => sid !== id)[Math.max(0, idx - 1)];
      if (next !== undefined) activeSession[path] = next;
      else delete activeSession[path];
    }
    return { sessions, activeSession };
  });
}

export async function renameSession(id: number, title: string) {
  try {
    await patchSessionMeta(id, { title });
  } catch (e) {
    showError(e);
  }
}

let metaQueue: Promise<unknown> = Promise.resolve();

/**
 * Changes some meta fields of a session. Requests go out one after another, each with the
 * latest local meta, so concurrent patches (title, snapshots) do not overwrite each other.
 */
export function patchSessionMeta(id: number, patch: Partial<SessionMeta>): Promise<void> {
  const x = get().sessions[id];
  if (!x) return Promise.resolve();
  set((s) => ({ sessions: { ...s.sessions, [id]: { ...x, meta: { ...x.meta, ...patch } } } }));
  const run = metaQueue.then(async () => {
    const cur = get().sessions[id];
    if (cur) upsertSession(await api.setSessionMeta(id, { ...cur.meta, ...patch }));
  });
  metaQueue = run.catch(() => {});
  return run;
}

export function upsertSession(x: SessionInfo) {
  set((s) => ({ sessions: { ...s.sessions, [x.id]: x } }));
}

export function markExited(id: number, code: number | null) {
  set((s) => {
    const x = s.sessions[id];
    if (!x) return {};
    return { sessions: { ...s.sessions, [id]: { ...x, alive: false, exit_code: code, foreground: null } } };
  });
}

export async function restartSession(id: number) {
  const x = get().sessions[id];
  if (!x) return;
  const path = x.meta?.worktreePath ?? x.cwd;
  const created = await newSession(path, x.meta?.projectId, x.meta?.order);
  if (created && x.meta?.title) await renameSession(created.id, x.meta.title);
  await closeSession(id);
  if (created) activateSession(created.id);
}

export function toggleCollapsed(projectId: string) {
  set((s) => ({ collapsed: { ...s.collapsed, [projectId]: !s.collapsed[projectId] } }));
}

// ---------- manual order (sidebar drag and drop) ----------

export async function reorderProjects(ids: string[]) {
  set((s) => ({ projects: applyOrder(s.projects, (p) => p.id, ids) }));
  try {
    await api.reorderProjects(ids);
  } catch (e) {
    showError(e);
  }
}

export async function setWorktreeOrder(projectId: string, paths: string[]) {
  set((s) => ({ projects: s.projects.map((p) => (p.id === projectId ? { ...p, worktreeOrder: paths } : p)) }));
  try {
    const updated = await api.setWorktreeOrder(projectId, paths);
    set((s) => ({ projects: s.projects.map((p) => (p.id === projectId ? updated : p)) }));
  } catch (e) {
    showError(e);
  }
}

// ---------- saved commands ----------

export async function setProjectCommands(projectId: string, commands: SavedCommand[]) {
  try {
    const updated = await api.setProjectCommands(projectId, commands);
    set((s) => ({ projects: s.projects.map((p) => (p.id === projectId ? updated : p)) }));
  } catch (e) {
    showError(e);
  }
}

/**
 * Runs a saved command in a new terminal tab of the worktree, named after the command. Saved
 * commands come from the repository: one not trusted on this machine (new or changed) is shown
 * in full first. The backend types the command only if it is trusted (`run_saved_command`).
 */
export async function runSavedCommand(worktreePath: string, cmd: SavedCommand) {
  const wt = findWorktree(worktreePath);
  if (!wt) return;
  const projectId = wt.project.id;
  try {
    if (!(await api.commandTrusted(projectId, cmd))) {
      const ok = await askTrust({
        title: t("trust.commandTitle", { name: cmd.name }),
        intro: t("trust.commandIntro"),
        rows: [
          [t("trust.name"), cmd.name],
          [t("trust.command"), cmd.command],
        ],
      });
      if (!ok) return;
      await api.trustCommand(projectId, cmd);
    }
  } catch (e) {
    showError(e);
    return;
  }
  const x = await newSession(worktreePath, projectId);
  if (!x) return;
  await renameSession(x.id, cmd.name);
  try {
    // The shell reads the line once it is ready.
    await api.runSavedCommand(projectId, x.id, cmd);
  } catch (e) {
    showError(e);
  }
}

/** Stores the order of one worktree's terminals in their daemon meta (shared by all windows). */
export async function reorderSessions(ids: number[]) {
  const changed: SessionInfo[] = [];
  set((s) => {
    const sessions = { ...s.sessions };
    ids.forEach((id, order) => {
      const x = sessions[id];
      if (!x || x.meta?.order === order) return;
      sessions[id] = { ...x, meta: { ...x.meta, order } };
      changed.push(sessions[id]);
    });
    return { sessions };
  });
  try {
    for (const x of changed) upsertSession(await api.setSessionMeta(x.id, x.meta));
  } catch (e) {
    showError(e);
  }
}
