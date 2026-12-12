import { open, ask } from "@tauri-apps/plugin-dialog";
import type React from "react";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { agentDot, agentName, agentText, taskText } from "./lib/agent";
import { moveKey, stepKey } from "./lib/order";
import { SIDEBAR_DEFAULT, clampSidebarWidth, loadSidebarWidth, saveSidebarWidth } from "./lib/sidebarWidth";
import { useShallow } from "zustand/react/shallow";
import { api, type Project, type SessionInfo, type Worktree } from "./api";
import {
  ORPHAN,
  activateSession,
  closeSession,
  findWorktree,
  groupOf,
  newSession,
  orphanSessions,
  refreshWorktrees,
  reorderProjects,
  reorderSessions,
  selectWorktree,
  sessionDot,
  sessionLabel,
  sessionsOf,
  setWorktreeOrder,
  showError,
  toggleCollapsed,
  useStore,
  worktreesOf,
} from "./store";
import { t } from "./i18n";
import { liveServers, openDevServer, useDevServers } from "./devservers";
import { devUrlLabel } from "./lib/devserver";
import { openMenu } from "./ContextMenu";
import { openSessionMenu } from "./sessionChanges";
import { focusTerminal } from "./terminals";
import { openSubagent } from "./layout";
import { subagentsOf, toggleExpanded, toggleShowOld, useSubagents } from "./subagents";
import { subDot, subStatusText, useNow } from "./SubagentView";
import { elapsedMs, formatElapsed, isFinished, runningCount, sidebarRows } from "./lib/subagents";
import { openForgePage, useForge } from "./integrations";
import { ciTone, ciTooltip, prTone, prTooltip, reviewMark } from "./lib/forge";
import { canCreatePr } from "./lib/pullRequest";
import { TicketChip, useHasTicket } from "./TicketChip";
import { AutomationChip, AutomationReady, useHasRun } from "./AutomationViews";
import { openAutomationDialog } from "./automation";
import { jiraReady, useJira } from "./jira";
import { openTicketWorktree } from "./TicketWorktreeDialog";

// ---------- reordering (drag and drop, ⌥↑/⌥↓) ----------
// Each list (projects, worktrees of one project, terminals of one worktree) is a
// scope; a drop only lands in the scope it was dragged from.

/** The dragged item, set synchronously in dragstart. */
let dragged: { scope: string; key: string } | null = null;
const useDropLine = create<{ drop: { scope: string; key: string; after: boolean } | null }>(() => ({ drop: null }));

function endDrag() {
  dragged = null;
  document.body.classList.remove("is-dragging");
  useDropLine.setState({ drop: null });
}

/**
 * Drag handle props (`handle`), drop target props (`target`) and the drop line
 * class for one item. `keys` reads the current order of the scope at drop time.
 */
function useReorder(scope: string, key: string, keys: () => string[], commit: (keys: string[]) => void) {
  const line = useDropLine((s) =>
    s.drop?.scope === scope && s.drop.key === key ? (s.drop.after ? "sb-drop-after" : "sb-drop-before") : "",
  );
  const apply = (move: (ks: string[]) => readonly string[]) => {
    const ks = keys();
    const next = move(ks);
    if (next !== ks) commit([...next]);
  };
  const handle = {
    draggable: true,
    tabIndex: 0,
    onDragStart: (e: React.DragEvent) => {
      e.stopPropagation();
      dragged = { scope, key };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", key);
      // Hides the native browser webviews, which would swallow the drag events.
      document.body.classList.add("is-dragging");
    },
    onDragEnd: endDrag,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      e.stopPropagation();
      apply((ks) => stepKey(ks, key, e.key === "ArrowUp" ? -1 : 1));
    },
  };
  const target = {
    onDragOver: (e: React.DragEvent) => {
      if (dragged?.scope !== scope) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const cur = useDropLine.getState().drop;
      if (cur?.scope !== scope || cur.key !== key || cur.after !== after) {
        useDropLine.setState({ drop: { scope, key, after } });
      }
    },
    onDrop: (e: React.DragEvent) => {
      const d = dragged;
      const drop = useDropLine.getState().drop;
      if (d?.scope !== scope || drop?.scope !== scope) return;
      e.preventDefault();
      endDrag();
      apply((ks) => moveKey(ks, d.key, drop.key, drop.after));
    },
  };
  return { handle, target, line };
}

async function addProject() {
  const dir = await open({ directory: true, multiple: false, title: t("sidebar.chooseFolder") });
  if (typeof dir !== "string") return;
  try {
    const p = await api.addProject(dir);
    const projects = await api.listProjects();
    useStore.setState({ projects });
    await refreshWorktrees(p);
    const main = useStore.getState().worktrees[p.id]?.[0];
    if (main) selectWorktree(main.path);
  } catch (e) {
    showError(e);
  }
}

export async function removeProject(p: Project) {
  const s = useStore.getState();
  const running = (s.worktrees[p.id] ?? []).flatMap((wt) => sessionsOf(wt.path));
  const ok = await ask(
    running.length
      ? t("project.remove.messageRunning", { name: p.name, count: running.length })
      : t("project.remove.message", { name: p.name }),
    {
      title: t("project.remove.title"),
      kind: "warning",
      okLabel: t("common.remove"),
      cancelLabel: t("common.cancel"),
    },
  );
  if (!ok) return;
  for (const x of running) await closeSession(x.id);
  try {
    await api.removeProject(p.id);
    useStore.setState((st) => ({ projects: st.projects.filter((q) => q.id !== p.id) }));
  } catch (e) {
    showError(e);
  }
}

async function removeWorktree(p: Project, wt: Worktree) {
  const sessions = sessionsOf(wt.path);
  const status = useStore.getState().status[wt.path];
  const dirty = status ? status.changed + status.untracked + status.conflicted : 0;
  const ok = await ask(
    t("worktree.remove.message", { name: wt.branch ?? wt.path, path: wt.path }) +
      (sessions.length ? "\n" + t("worktree.remove.terminals", { count: sessions.length }) : "") +
      (dirty ? "\n\n" + t("worktree.remove.dirty", { count: dirty }) : ""),
    { title: t("worktree.remove"), kind: "warning", okLabel: t("common.remove"), cancelLabel: t("common.cancel") },
  );
  if (!ok) return;
  for (const x of sessions) await closeSession(x.id);
  try {
    await api.removeWorktree(p.path, wt.path, dirty > 0);
  } catch (e) {
    showError(e);
  }
  await refreshWorktrees(p);
  if (useStore.getState().selectedWorktree === wt.path) selectWorktree(p.path);
}

function SessionRow({ x, group, active }: { x: SessionInfo; group: string; active: boolean }) {
  const { handle, target, line } = useReorder(
    `s:${group}`,
    String(x.id),
    () => sessionsOf(group).map((y) => String(y.id)),
    (ids) => void reorderSessions(ids.map(Number)),
  );
  const label = useStore((s) => sessionLabel(x, s));
  const agent = useStore((s) => s.agents[x.id]);
  const dot = useStore(useShallow((s) => sessionDot(x, s, false)));
  const unseen = useStore((s) => !!s.bell[x.id]);
  const tasks = agent && taskText(agent);
  const servers = useDevServers(useShallow((s) => liveServers(x.id, s).map((d) => d.url)));
  const subRunning = useSubagents((s) =>
    agent?.agent === "claude" ? runningCount(subagentsOf(s, agent.sessionId)) : 0,
  );
  // "n subagents running" from the transcripts, more precise than SessionPulse's counter.
  const state = agent && agentText(agent);
  const stateText =
    agent?.state === "working" && subRunning
      ? agent.detail === "subagent"
        ? t("sub.runningCount", { count: subRunning })
        : `${state} · ${t("sub.runningCount", { count: subRunning })}`
      : state;
  return (
    <>
      <div
        {...handle}
        {...target}
        className={`row session-row ${active ? "is-active" : ""} ${x.meta?.minimized ? "is-minimized" : ""} ${line}`}
        onClick={() => (activateSession(x.id), focusTerminal(x.id))}
        onContextMenu={(e) => openSessionMenu(e, x.id)}
        title={agent ? `${agentName(agent)}: ${stateText} · ${x.cwd}` : x.cwd}
      >
        <span className="session-main">
          <span className={`dot dot-${dot.kind}`} title={dot.title} />
          <span className="row-label">{label}</span>
          {unseen && (
            <span className="new-tag" title={t("term.attention")}>
              {t("term.new")}
            </span>
          )}
          {agent ? (
            <span className={`agent-state agent-${agentDot(agent)}`}>
              <span className={`agent-badge agent-is-${agent.agent}`}>{agentName(agent)}</span>
              {stateText}
              {tasks && <span className="agent-tasks"> {tasks}</span>}
            </span>
          ) : (
            x.foreground && x.meta?.title && <span className="row-meta">{x.foreground}</span>
          )}
        </span>
        {servers.length > 0 && (
          // A line of its own under name and status.
          <span className="dev-chips">
            {servers.map((url) => (
              <button
                key={url}
                className="dev-chip"
                title={t("sidebar.devServer", { url })}
                onClick={(e) => (e.stopPropagation(), openDevServer(x.id, url))}
              >
                {devUrlLabel(url)}
              </button>
            ))}
          </span>
        )}
      </div>
      {agent?.agent === "claude" && <SubagentRows termId={x.id} root={group} sessionId={agent.sessionId} />}
    </>
  );
}

/** Subagents of the Claude session in a terminal; a click opens the transcript in a tab. */
function SubagentRows({ termId, root, sessionId }: { termId: number; root: string; sessionId: string }) {
  const list = useSubagents((s) => subagentsOf(s, sessionId));
  const expanded = useSubagents((s) => !!s.expanded[termId]);
  const showOld = useSubagents((s) => !!s.showOld[termId]);
  const now = useNow(5000);
  if (!list.length) return null;
  const r = sidebarRows(list, now, showOld);
  const old = showOld ? sidebarRows(list, now).hidden : r.hidden;
  const open = !r.fold || expanded;
  return (
    <>
      {r.fold && (
        <div className="row sub-row sub-fold" onClick={() => toggleExpanded(termId)}>
          <span className="chevron">{expanded ? "▾" : "▸"}</span>
          <span className="row-label">{t("sub.count", { count: r.rows.length })}</span>
          {r.running > 0 && <span className="sub-meta agent-busy">{t("sub.runningCount", { count: r.running })}</span>}
        </div>
      )}
      {open &&
        r.rows.map((a) => (
          <div
            key={a.agentId}
            className={`row sub-row ${isFinished(a) ? "is-finished" : ""}`}
            title={`${t("sub.open", { name: a.description })}\n${a.agentType} · ${subStatusText(a)}`}
            onClick={() => {
              if (useStore.getState().selectedWorktree !== root) selectWorktree(root);
              openSubagent(root, sessionId, a.agentId, a.description);
            }}
          >
            <span className={`dot dot-${subDot(a)}`} />
            <span className="row-label">{a.description || a.agentId}</span>
            {a.worktreePath && a.worktreePath !== root ? (
              <span className="sub-type" title={t("sub.inWorktree", { path: a.worktreePath })}>
                ⎇ {worktreeName(a.worktreePath)}
              </span>
            ) : (
              a.agentType && <span className="sub-type">{a.agentType}</span>
            )}
            <span className="sub-meta">{formatElapsed(elapsedMs(a, now))}</span>
          </div>
        ))}
      {open && old > 0 && (
        <div className="row sub-row sub-more" onClick={() => toggleShowOld(termId)}>
          <span className="row-label">{showOld ? t("sub.hideOld") : t("sub.showOld", { count: old })}</span>
        </div>
      )}
    </>
  );
}

/** Branch (or folder name) of a worktree path, for subagent rows. */
function worktreeName(path: string): string {
  return findWorktree(path)?.wt.branch ?? path.split("/").pop() ?? path;
}

/**
 * Running subagents of a Claude session elsewhere that work in this worktree (started with
 * their own worktree): shown here too, so a worktree without a terminal does not look idle.
 * A click opens the subagent in its parent's worktree, where its transcript belongs.
 */
function GuestSubagents({ path }: { path: string }) {
  // Stable element references for the selector: the subagent objects from the store, and their
  // session ids alongside.
  const agents = useSubagents(
    useShallow((s) =>
      Object.values(s.bySession).flatMap((list) => list.filter((a) => a.worktreePath === path && !isFinished(a))),
    ),
  );
  const sids = useSubagents(
    useShallow((s) =>
      Object.entries(s.bySession).flatMap(([sid, list]) =>
        list.filter((a) => a.worktreePath === path && !isFinished(a)).map(() => sid),
      ),
    ),
  );
  const guests = agents.map((a, i) => ({ sid: sids[i], a }));
  // Parent terminal per guest as "root\u0000label" (primitives keep the selector stable).
  const parentKeys = useStore(
    useShallow((s) =>
      guests.map(({ sid }) => {
        const x = Object.values(s.sessions).find((y) => s.agents[y.id]?.sessionId === sid);
        return x ? `${groupOf(x, s)}\u0000${sessionLabel(x, s)}` : "";
      }),
    ),
  );
  const parents = parentKeys.map((k) => (k ? { root: k.split("\u0000")[0], label: k.split("\u0000")[1] } : null));
  const now = useNow(5000);
  if (!guests.length) return null;
  return (
    <>
      {guests.map(({ sid, a }, i) => {
        const parent = parents[i];
        return (
          <div
            key={a.agentId}
            className="row sub-row sub-guest"
            title={`${t("sub.open", { name: a.description })}\n${a.agentType} · ${subStatusText(a)}`}
            onClick={() => {
              if (!parent) return;
              if (useStore.getState().selectedWorktree !== parent.root) selectWorktree(parent.root);
              openSubagent(parent.root, sid, a.agentId, a.description);
            }}
          >
            <span className={`dot dot-${subDot(a)}`} />
            <span className="row-label">{a.description || a.agentId}</span>
            {parent && <span className="sub-type">{t("sub.from", { name: parent.label })}</span>}
            <span className="sub-meta">{formatElapsed(elapsedMs(a, now))}</span>
          </div>
        );
      })}
    </>
  );
}

/**
 * Pull request and CI of the worktree's branch (Gitea), on a line of its own under the name:
 * a chip "#12" coloured by state, the CI dot and the PR title. Nothing without a configured host.
 */
/**
 * CI of the worktree's branch next to its name, in words ("CI ok", "CI läuft", "CI rot"):
 * a bare dot was hard to tell from the session dots, and "✗" looked like a close button.
 */
/** "+ PR" next to the branch name while the branch has no pull request (not on the main worktree). */
function PrOfferChip({ path, isMain }: { path: string; isMain: boolean }) {
  const offer = useForge((s) => !!s.info[path] && !s.info[path]?.pr);
  if (!offer || isMain) return null;
  return (
    <button
      className="forge-chip forge-create"
      title={t("pr.menu")}
      onClick={(e) => (e.stopPropagation(), useStore.setState({ showCreatePr: path }))}
    >
      {t("pr.chip")}
    </button>
  );
}

function CiChip({ path }: { path: string }) {
  const ci = useForge((s) => s.info[path]?.ci);
  const error = useForge((s) => s.error[path]);
  if (!ci) return null;
  const tone = ciTone(ci);
  const stale = error ? `\n\n${t("forge.error", { error })}` : "";
  return (
    <button
      className={`forge-ci forge-ci-${tone}`}
      title={ciTooltip(ci) + stale}
      onClick={(e) => (e.stopPropagation(), ci.url && openForgePage(path, ci.url))}
    >
      {t(`forge.chip.${tone}`)}
    </button>
  );
}

function ForgeLine({ path }: { path: string }) {
  const info = useForge((s) => s.info[path]);
  const error = useForge((s) => s.error[path]);
  const ticket = useHasTicket(path);
  const run = useHasRun(path);
  if (!ticket && !run && !info?.pr) return null;
  const pr = info?.pr;
  const open = (url: string) => (e: React.MouseEvent) => (e.stopPropagation(), openForgePage(path, url));
  const stale = error ? `\n\n${t("forge.error", { error })}` : "";
  return (
    <div className="forge-line">
      <TicketChip path={path} withSummary={!pr} />
      <AutomationChip path={path} />
      {info && pr && (
        <button className={`forge-chip forge-${prTone(pr)}`} title={prTooltip(info, pr) + stale} onClick={open(pr.url)}>
          #{pr.number}
          {reviewMark(pr) && <span className={`forge-review forge-review-${pr.review}`}>{reviewMark(pr)}</span>}
        </button>
      )}
      {pr && (
        <span className="forge-title" title={pr.title}>
          {pr.title}
        </span>
      )}
    </div>
  );
}

function WorktreeRow({ p, wt }: { p: Project; wt: Worktree }) {
  const selected = useStore((s) => s.selectedWorktree === wt.path);
  const status = useStore((s) => s.status[wt.path]);
  const sessions = useStore(useShallow((s) => sessionsOf(wt.path, s)));
  const activeId = useStore((s) => (selected ? s.activeSession[wt.path] : undefined));
  const servers = useDevServers((s) => sessions.flatMap((x) => liveServers(x.id, s).map((d) => d.url)).join("\n"));
  const name = wt.noGit ? t("common.folder") : (wt.branch ?? `(${wt.head?.slice(0, 7) ?? "detached"})`);
  const { handle, target, line } = useReorder(
    `wt:${p.id}`,
    wt.path,
    () => {
      const cur = useStore.getState().projects.find((q) => q.id === p.id) ?? p;
      return worktreesOf(cur).map((w) => w.path);
    },
    (paths) => void setWorktreeOrder(p.id, paths),
  );

  return (
    <div className={`wt ${line}`} {...target}>
      <div
        {...handle}
        className={`row wt-row ${selected ? "is-selected" : ""}`}
        onClick={() => selectWorktree(wt.path)}
        onContextMenu={(e) => {
          if (!wt.branch || !canCreatePr(useForge.getState().info[wt.path])) return;
          openMenu(e, [{ label: t("pr.menu"), run: () => useStore.setState({ showCreatePr: wt.path }) }]);
        }}
        title={servers ? `${wt.path}\n${t("sidebar.devServers")}\n${servers}` : wt.path}
      >
        <span className={`wt-icon ${wt.isMain ? "is-main" : ""}`}>{wt.isMain ? "◆" : "◇"}</span>
        <span className="row-label">{name}</span>
        <PrOfferChip path={wt.path} isMain={wt.isMain} />
        <CiChip path={wt.path} />
        {status && (
          <span className="git-badges">
            {status.conflicted > 0 && (
              <span className="badge badge-conflict" title={t("sidebar.conflicts")}>
                !{status.conflicted}
              </span>
            )}
            {status.changed + status.untracked > 0 && (
              <span className="badge badge-dirty" title={t("sidebar.changedFiles")}>
                ±{status.changed + status.untracked}
              </span>
            )}
            {status.ahead > 0 && (
              <span className="badge" title={t("sidebar.ahead")}>
                ↑{status.ahead}
              </span>
            )}
            {status.behind > 0 && (
              <span className="badge" title={t("sidebar.behind")}>
                ↓{status.behind}
              </span>
            )}
          </span>
        )}
        <span className="row-actions">
          <button
            className="icon-btn"
            title={t("sidebar.newTerminal")}
            onClick={(e) => (e.stopPropagation(), void newSession(wt.path, p.id))}
          >
            +
          </button>
          {!wt.isMain && (
            <button
              className="icon-btn"
              title={t("worktree.remove")}
              onClick={(e) => (e.stopPropagation(), void removeWorktree(p, wt))}
            >
              ×
            </button>
          )}
        </span>
      </div>
      {!wt.noGit && <ForgeLine path={wt.path} />}
      {sessions.map((x) => (
        <SessionRow key={x.id} x={x} group={wt.path} active={x.id === activeId} />
      ))}
      <GuestSubagents path={wt.path} />
    </div>
  );
}

function ProjectBlock({ p }: { p: Project }) {
  const worktrees = useStore(useShallow((s) => (s.worktrees[p.id] ? worktreesOf(p, s) : undefined)));
  const collapsed = useStore((s) => !!s.collapsed[p.id]);
  const count = useStore((s) => (s.worktrees[p.id] ?? []).reduce((n, wt) => n + sessionsOf(wt.path, s).length, 0));
  const isGit = !!worktrees && !worktrees[0]?.noGit;
  const { handle, target, line } = useReorder(
    "projects",
    p.id,
    () => useStore.getState().projects.map((q) => q.id),
    (ids) => void reorderProjects(ids),
  );
  return (
    <div className={`project ${line}`} {...target}>
      <div
        {...handle}
        className="row project-row"
        onClick={() => toggleCollapsed(p.id)}
        onContextMenu={(e) =>
          openMenu(e, [
            ...(isGit ? [{ label: t("cleanup.menu"), run: () => useStore.setState({ showCleanup: p.id }) }] : []),
            ...(isGit && jiraReady(useJira.getState())
              ? [{ label: t("jira.newWorktree"), run: () => openTicketWorktree(p.id) }]
              : []),
            ...(isGit ? [{ label: t("auto.menu"), run: () => openAutomationDialog(p.path) }] : []),
            { label: t("integrations.menu"), run: () => useStore.setState({ showIntegrations: true }) },
          ])
        }
        title={p.path}
      >
        <span className="chevron">{collapsed ? "▸" : "▾"}</span>
        <span className="row-label">{p.name}</span>
        {p.settingsWarning && (
          <span className="settings-warning" title={t("sidebar.settingsWarning", { error: p.settingsWarning })}>
            ⚠
          </span>
        )}
        {collapsed && count > 0 && <span className="row-meta">{count}</span>}
        <span className="row-actions">
          {isGit && (
            <button
              className="icon-btn"
              title={t("sidebar.newWorktree")}
              onClick={(e) => (e.stopPropagation(), useStore.setState({ showNewWorktree: p.id }))}
            >
              ⑂
            </button>
          )}
          <button
            className="icon-btn"
            title={t("sidebar.commands")}
            onClick={(e) => (e.stopPropagation(), useStore.setState({ showCommands: p.id }))}
          >
            ▶
          </button>
          <button
            className="icon-btn"
            title={t("sidebar.removeProjectTitle")}
            onClick={(e) => (e.stopPropagation(), void removeProject(p))}
          >
            ×
          </button>
        </span>
      </div>
      {!collapsed && isGit && <AutomationReady projectPath={p.path} />}
      {!collapsed && (worktrees ?? []).map((wt) => <WorktreeRow key={wt.path} p={p} wt={wt} />)}
    </div>
  );
}

function OrphanBlock() {
  const list = useStore(useShallow((s) => orphanSessions(s)));
  const selected = useStore((s) => s.selectedWorktree === ORPHAN);
  const activeId = useStore((s) => s.activeSession[ORPHAN]);
  if (!list.length) return null;
  return (
    <div className="project">
      <div className={`row project-row ${selected ? "is-selected" : ""}`} onClick={() => selectWorktree(ORPHAN)}>
        <span className="chevron">▾</span>
        <span className="row-label">{t("sidebar.otherSessions")}</span>
      </div>
      {list.map((x) => (
        <SessionRow key={x.id} x={x} group={ORPHAN} active={selected && x.id === activeId} />
      ))}
    </div>
  );
}

/** Drag handle on the sidebar's right edge; double-click restores the default width. */
function useSidebarWidth() {
  const [width, setWidth] = useState(() => clampSidebarWidth(loadSidebarWidth(), window.innerWidth));
  useEffect(() => {
    const onResize = () => setWidth((w) => clampSidebarWidth(w, window.innerWidth));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const start = width;
    let last = start;
    document.body.classList.add("resizing-col");
    const move = (ev: PointerEvent) => {
      last = clampSidebarWidth(start + ev.clientX - startX, window.innerWidth);
      setWidth(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing-col");
      saveSidebarWidth(last);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const reset = () => {
    const w = clampSidebarWidth(SIDEBAR_DEFAULT, window.innerWidth);
    setWidth(w);
    saveSidebarWidth(SIDEBAR_DEFAULT);
  };
  return { width, onPointerDown, reset };
}

export function Sidebar() {
  const projects = useStore((s) => s.projects);
  const { width, onPointerDown, reset } = useSidebarWidth();
  return (
    <aside className="sidebar" style={{ width }}>
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        title={t("sidebar.resize")}
        onPointerDown={onPointerDown}
        onDoubleClick={reset}
      />
      <div className="sidebar-head">
        <span className="brand">{t("sidebar.projects")}</span>
        <button
          id="add-project"
          className="btn-small"
          onClick={() => void addProject()}
          title={t("sidebar.addProjectTitle")}
        >
          {t("sidebar.addProject")}
        </button>
      </div>
      <div
        className="sidebar-list"
        // Over a gap or a foreign list: no drop line (child targets accept first).
        onDragOver={(e) => {
          if (!e.defaultPrevented) useDropLine.setState({ drop: null });
        }}
      >
        {projects.length === 0 && <p className="empty-hint">{t("sidebar.noProjects")}</p>}
        {projects.map((p) => (
          <ProjectBlock key={p.id} p={p} />
        ))}
        <OrphanBlock />
      </div>
      <div className="sidebar-foot" title={t("sidebar.shortcuts")}>
        {t("sidebar.footer")}
      </div>
    </aside>
  );
}
