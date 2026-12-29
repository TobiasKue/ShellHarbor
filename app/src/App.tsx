import { useEffect } from "react";
import type { DaemonEvent } from "./api";
import {
  ORPHAN,
  activateSession,
  allWorktrees,
  findWorktree,
  loadAll,
  markExited,
  refreshSessions,
  refreshStatus,
  refreshWorktrees,
  removeSessionLocal,
  selectWorktree,
  sessionsOf,
  upsertSession,
  groupOf,
  jumpToNextAttention,
  useStore,
  newSession,
  restoreSessions,
} from "./store";
import { configureTerminals, getTerm, peekTerm, setAllFontSize } from "./terminals";
import { Sidebar } from "./Sidebar";
import { TitleBar } from "./TitleBar";
import { Workspace } from "./Workspace";
import { NewWorktreeDialog } from "./NewWorktreeDialog";
import { CommandsDialog } from "./CommandsDialog";
import { CleanupDialog } from "./CleanupDialog";
import { IntegrationsDialog } from "./IntegrationsDialog";
import { CreatePrDialog } from "./CreatePrDialog";
import { startForgePolling } from "./integrations";
import { startJiraPolling } from "./jira";
import { TicketWorktreeHost } from "./TicketWorktreeDialog";
import { AutomationHost } from "./AutomationDialog";
import { TrustDialog } from "./TrustDialog";
import { startAutomation } from "./automation";
import { ContextMenu } from "./ContextMenu";
import { ChangesOffer } from "./ChangesOffer";
import { ask } from "@tauri-apps/plugin-dialog";
import { Palette } from "./Palette";
import { appCombo } from "./lib/keys";
import { listenNotificationClicks, listenUnknownLinks, trackBadge } from "./notify";
import { fileLinkCandidates } from "./lib/cwd";
import { api } from "./api";
import { openFile, reloadProjectSettings, useFiles } from "./files";
import { anyDirty } from "./docs";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { shownTabs } from "./lib/windows";
import {
  LABEL,
  claimTabs,
  forgetWindow,
  listenHere,
  newWindow,
  onBellCleared,
  otherWindows,
  reportDirty,
  sendBellCleared,
  startWindows,
  useWindows,
} from "./windows";
import { WebLayer } from "./Web";
import { addDevUrls, startDevServerChecks } from "./devservers";
import { startSubagentPolling } from "./subagents";
import { flagAttention, noteOutput, scheduleAgents, startAgentPolling } from "./agents";
import { closeTab, confirmClose } from "./Dock";
import { t } from "./i18n";
import { openUrl } from "./openUrl";
import {
  currentGroup,
  cycleTab as cycleGroupTab,
  isLocalUrl,
  openBrowser,
  useLayout,
  showTool,
  toggleDocs,
  toggleGrid,
  toggleTools,
} from "./layout";

const VIEWER_KEYS = ["t", "w", "n", "o", "p", "b", "e", "j"];

async function openFileLink(id: number, path: string, line?: number, column?: number) {
  const s = useStore.getState();
  const x = s.sessions[id];
  if (!x) return;
  const base = x.meta?.worktreePath ?? x.cwd;
  const candidates = fileLinkCandidates(path, {
    shell: peekTerm(id)?.shellCwd,
    worktree: x.meta?.worktreePath,
    start: x.cwd,
  });
  for (const c of candidates) {
    if ((await api.fileMtime(c).catch(() => null)) === null) continue;
    if (await api.openDir(c).catch(() => false)) return;
    // Open in the worktree that contains the file, if it is one of ours.
    const owner = allWorktrees(s)
      .map((w) => w.wt.path)
      .filter((p) => c.startsWith(p + "/"))
      .sort((a, b) => b.length - a.length)[0];
    if (owner && owner !== s.selectedWorktree) selectWorktree(owner);
    openFile(owner ?? base, c, line, column);
    return;
  }
  useStore.setState({ error: t("app.fileNotFound", { path }) });
}

/** Quits the app; asks first if a window has unsaved edits. */
async function requestQuit() {
  if (anyDirty() || useWindows.getState().dirty.some((l) => l !== LABEL)) {
    const ok = await ask(t("app.quit.message"), {
      title: t("app.quit.title"),
      kind: "warning",
      okLabel: t("app.quit.title"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
  }
  await api.quitApp();
}

/** Closing this window: like quitting when it is the last one. */
async function onCloseRequested(ev: { preventDefault(): void }) {
  if (!otherWindows().length) {
    if (!anyDirty()) return;
    ev.preventDefault();
    await requestQuit();
    return;
  }
  if (anyDirty()) {
    ev.preventDefault();
    const ok = await ask(t("app.closeWindow.message"), {
      title: t("app.closeWindow.title"),
      kind: "warning",
      okLabel: t("app.closeWindow.title"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    forgetWindow();
    await getCurrentWindow().destroy();
    return;
  }
  forgetWindow();
}

/** Tells the backend which terminals and browser tabs this window shows. */
function claimShown() {
  const sel = useStore.getState().selectedWorktree;
  const w = sel ? useLayout.getState().wt[sel] : undefined;
  claimTabs(w ? shownTabs(w.root) : []);
}

function inViewer(): boolean {
  return !!document.activeElement?.closest(".viewer, .modal, .palette");
}

function isAppShortcut(e: KeyboardEvent): boolean {
  const c = appCombo(e);
  if (!c) return false;
  const k = c.key;
  // Inside the editor, keep its own bindings (⌘[ ], ⌘K, ⌘↑, ⌘F …).
  if (inViewer()) return VIEWER_KEYS.includes(k) || (k === "f" && c.shift);
  return (
    [
      "t",
      "w",
      "g",
      "k",
      "n",
      "o",
      "p",
      "b",
      "e",
      "f",
      "j",
      "=",
      "+",
      "-",
      "0",
      "[",
      "]",
      "{",
      "}",
      "arrowup",
      "arrowdown",
    ].includes(k) || /^[1-9]$/.test(k)
  );
}

configureTerminals(
  {
    onOutput: noteOutput,
    onBell: flagAttention,
    onTitle(id, title) {
      useStore.setState((s) => ({ termTitle: { ...s.termTitle, [id]: title } }));
    },
    onProgramStatus: scheduleAgents,
    programOf(id) {
      const s = useStore.getState();
      const a = s.agents[id];
      return {
        agent: a && a.state !== "ended" ? a.agent : undefined,
        foreground: s.sessions[id]?.foreground ?? null,
      };
    },
    isAppShortcut,
    onFileLink: (id, path, line, column) => void openFileLink(id, path, line, column),
    onUrl(id, uri) {
      const x = useStore.getState().sessions[id];
      if (!x || !isLocalUrl(uri)) return openUrl(uri);
      const root = groupOf(x);
      if (root !== useStore.getState().selectedWorktree) selectWorktree(root);
      openBrowser(root, uri);
    },
    onDevUrls: addDevUrls,
  },
  useStore.getState().fontSize,
);

async function closeActive() {
  const s = useStore.getState();
  const sel = s.selectedWorktree;
  const id = sel ? s.activeSession[sel] : undefined;
  const x = id !== undefined ? s.sessions[id] : undefined;
  if (x) await confirmClose(x);
}

function cycleTab(delta: number) {
  const sel = useStore.getState().selectedWorktree;
  if (sel) cycleGroupTab(sel, delta);
}

function cycleWorktree(delta: number) {
  const s = useStore.getState();
  const keys = allWorktrees(s)
    .filter((x) => !s.collapsed[x.project.id])
    .map((x) => x.wt.path);
  if (sessionsOf(ORPHAN).length) keys.push(ORPHAN);
  if (!keys.length) return;
  const idx = keys.indexOf(s.selectedWorktree ?? "");
  selectWorktree(keys[(idx + delta + keys.length) % keys.length]);
}

function changeFont(delta: number | null) {
  const size = delta === null ? 13 : Math.min(28, Math.max(9, useStore.getState().fontSize + delta));
  useStore.setState({ fontSize: size });
  setAllFontSize(size);
}

function onKeyDown(e: KeyboardEvent) {
  if (!isAppShortcut(e)) return;
  const s = useStore.getState();
  const sel = s.selectedWorktree;
  const { key: k, shift } = appCombo(e)!;
  e.preventDefault();
  e.stopPropagation();
  if (k === "t") {
    const wt = findWorktree(sel);
    if (wt) void newSession(wt.wt.path, wt.project.id);
  } else if (k === "w") {
    const tab = sel ? currentGroup(sel)?.active : null;
    if (sel && tab) void closeTab(sel, tab);
    else void closeActive();
  } else if (k === "p") useStore.setState({ palette: shift ? "goto" : "files" });
  else if (k === "b" && sel) toggleTools(sel);
  else if (k === "f" && shift) {
    if (sel) showTool(sel, "search");
  } else if (k === "f") {
    const id = sel ? s.activeSession[sel] : undefined;
    if (id !== undefined) useStore.setState({ termSearch: id });
  } else if (k === "e" && sel) toggleDocs(sel);
  else if (k === "g" && sel) toggleGrid(sel);
  else if (k === "j") jumpToNextAttention();
  else if (k === "k" && sel) {
    const id = s.activeSession[sel];
    if (id !== undefined) peekTerm(id)?.term.clear();
  } else if (k === "n" && shift) newWindow((error) => useStore.setState({ error }));
  else if (k === "n") {
    const wt = findWorktree(sel);
    if (wt && !wt.wt.noGit) useStore.setState({ showNewWorktree: wt.project.id });
  } else if (k === "o") document.getElementById("add-project")?.click();
  else if (k === "=" || k === "+") changeFont(1);
  else if (k === "-") changeFont(-1);
  else if (k === "0") changeFont(null);
  else if (k === "]" || k === "}") cycleTab(1);
  else if (k === "[" || k === "{") cycleTab(-1);
  else if (k === "arrowdown") cycleWorktree(1);
  else if (k === "arrowup") cycleWorktree(-1);
  else if (/^[1-9]$/.test(k) && sel) {
    const list = sessionsOf(sel);
    const target = k === "9" ? list[list.length - 1] : list[Number(k) - 1];
    if (target) activateSession(target.id);
  }
}

const closePalette = () => useStore.setState({ palette: null });

export function App() {
  const disconnected = useStore((s) => s.disconnected);
  const error = useStore((s) => s.error);
  const info = useStore((s) => s.info);
  const showNewWorktree = useStore((s) => s.showNewWorktree);
  const showCommands = useStore((s) => s.showCommands);
  const showCleanup = useStore((s) => s.showCleanup);
  const showIntegrations = useStore((s) => s.showIntegrations);
  const showCreatePr = useStore((s) => s.showCreatePr);
  const palette = useStore((s) => s.palette);
  const restorable = useStore((s) => s.restorable);
  const sessionIds = useStore((s) => Object.keys(s.sessions).join(","));

  useEffect(() => {
    // Links (shellharbor://open) that started the app wait until the sessions are known.
    void loadAll().then(() => api.deepLinkReady().catch(() => {}));
    const stopWindows = startWindows(useStore.getState().selectedWorktree, claimShown);
    const stopClaims = [
      useLayout.subscribe(claimShown),
      useStore.subscribe((s, p) => {
        if (s.selectedWorktree !== p.selectedWorktree) claimShown();
        // A bell cleared here is cleared in the other windows too.
        for (const [id, on] of Object.entries(p.bell)) if (on && !s.bell[Number(id)]) sendBellCleared(Number(id));
      }),
      useFiles.subscribe((s, p) => {
        if (s.dirty !== p.dirty) reportDirty(anyDirty());
      }),
    ];
    const unsubs = [
      onBellCleared((id) => useStore.setState((s) => (s.bell[id] ? { bell: { ...s.bell, [id]: false } } : {}))),
      listenHere<DaemonEvent>("daemon-event", ({ payload: ev }) => {
        if (ev.type === "created" || ev.type === "updated") upsertSession(ev.session);
        else if (ev.type === "exited") {
          markExited(ev.id, ev.code);
          flagAttention(ev.id, "exit");
        } else if (ev.type === "removed") removeSessionLocal(ev.id);
      }),
      listenHere("daemon-disconnected", () => useStore.setState({ disconnected: true })),
      listenHere("quit-requested", () => void requestQuit()),
      listenNotificationClicks(),
      listenUnknownLinks(),
      getCurrentWindow().onCloseRequested(onCloseRequested),
    ];
    window.addEventListener("keydown", onKeyDown, true);
    const stopBadge = trackBadge();
    const stopDevServers = startDevServerChecks();
    const stopSubagents = startSubagentPolling();
    const stopForge = startForgePolling();
    const stopJira = startJiraPolling();
    const stopAutomation = startAutomation();

    const sessionsTimer = window.setInterval(() => void refreshSessions().catch(() => {}), 2500);
    const statusTimer = window.setInterval(() => {
      const s = useStore.getState();
      void refreshStatus(
        allWorktrees(s)
          .filter((x) => !s.collapsed[x.project.id] && !x.wt.noGit)
          .map((x) => x.wt.path),
      );
    }, 5000);
    const stopAgents = startAgentPolling();
    const onFocus = () => {
      const s = useStore.getState();
      s.projects.forEach((p) => void refreshWorktrees(p));
      void reloadProjectSettings();
      const sel = s.selectedWorktree;
      const id = sel ? s.activeSession[sel] : undefined;
      if (id !== undefined) useStore.setState((st) => ({ bell: { ...st.bell, [id]: false } }));
    };
    window.addEventListener("focus", onFocus);
    void refreshStatus([]);

    return () => {
      unsubs.forEach((u) => void u.then((f) => f()));
      stopWindows();
      stopClaims.forEach((f) => f());
      window.removeEventListener("keydown", onKeyDown, true);
      stopBadge();
      stopDevServers();
      stopSubagents();
      stopForge();
      stopJira();
      stopAutomation();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(sessionsTimer);
      window.clearInterval(statusTimer);
      stopAgents();
    };
  }, []);

  // Every session gets its terminal (and output stream) right away, so activity is
  // tracked even for sessions that are not on screen.
  useEffect(() => {
    for (const id of sessionIds.split(",").filter(Boolean).map(Number)) getTerm(id);
  }, [sessionIds]);

  // First status load once worktrees are known.
  const wtKey = useStore((s) =>
    allWorktrees(s)
      .map((x) => x.wt.path)
      .join("|"),
  );
  useEffect(() => {
    const s = useStore.getState();
    void refreshStatus(
      allWorktrees(s)
        .filter((x) => !x.wt.noGit)
        .map((x) => x.wt.path),
    );
  }, [wtKey]);

  return (
    <>
      <TitleBar />
      <div className="app">
        <Sidebar />
        <div className="main-col">
          <Workspace />
          {/* Notices take their own strip under the workspace instead of covering the terminal. */}
          <div className="notice-bar">
            {disconnected && (
              <div className="banner banner-error">
                {t("app.disconnected")}
                <button onClick={() => location.reload()}>{t("app.reconnect")}</button>
              </div>
            )}
            {error && (
              <div className="banner banner-error" role="alert">
                <span className="banner-text">{error}</span>
                <button onClick={() => useStore.setState({ error: null })}>OK</button>
              </div>
            )}
            {info && (
              <div className="banner banner-info" role="status">
                <span className="banner-text">{info}</span>
                <button onClick={() => useStore.setState({ info: null })}>OK</button>
              </div>
            )}
            {restorable && (
              <div className="banner banner-info">
                {t("app.restore.question", { count: restorable.length })}
                <button className="primary" onClick={() => void restoreSessions()}>
                  {t("app.restore.yes")}
                </button>
                <button onClick={() => useStore.setState({ restorable: null })}>{t("app.restore.no")}</button>
              </div>
            )}
            <ChangesOffer />
          </div>
        </div>
        <WebLayer />
        {showNewWorktree && <NewWorktreeDialog projectId={showNewWorktree} />}
        {showCommands && <CommandsDialog projectId={showCommands} />}
        {showCleanup && <CleanupDialog projectId={showCleanup} />}
        {showIntegrations && <IntegrationsDialog />}
        {showCreatePr && <CreatePrDialog path={showCreatePr} />}
        <TicketWorktreeHost />
        <AutomationHost />
        <TrustDialog />
        <ContextMenu />
        {palette && <Palette mode={palette} onClose={closePalette} />}
      </div>
    </>
  );
}
