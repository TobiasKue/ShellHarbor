// "What did this session change?": snapshots at terminal and agent start, and the Changes
// panel compared with them. Agent-agnostic: any status in `useStore().agents` with a session id
// starts a run.
import type React from "react";
import { create } from "zustand";
import { openMenu } from "./ContextMenu";
import { api, type AgentStatus, type SessionInfo } from "./api";
import { setCompareBase } from "./files";
import { showTool } from "./layout";
import { agentSnapshotDue, pickSnapshot, sinceBase } from "./lib/since";
import { activateSession, findWorktree, minimizeSession, patchSessionMeta, showError, useStore } from "./store";
import { t } from "./i18n";
import { isLeader } from "./windows";

/** Banner after an agent finished: its run changed `count` files. */
export const useChangesOffer = create<{ offer: { id: number; count: number } | null }>(() => ({ offer: null }));

/** The git worktree a session belongs to, if it is one of ours. */
function gitRoot(x: SessionInfo | undefined): string | null {
  const root = x?.meta?.worktreePath ?? null;
  const wt = findWorktree(root);
  return root && wt && !wt.wt.noGit ? root : null;
}

export function canShowChanges(x: SessionInfo | undefined): boolean {
  return gitRoot(x) !== null;
}

/** Opens the Changes panel of the session's worktree, compared with the session's snapshot. */
export async function showSessionChanges(id: number) {
  const x = useStore.getState().sessions[id];
  const root = gitRoot(x);
  if (!x || !root) {
    showError(t("since.noGit"));
    return;
  }
  let snap = pickSnapshot(x.meta)?.snap;
  if (!snap) {
    // Terminal from before this feature: start counting now (the label shows the time).
    try {
      snap = await api.sessionSnapshot(root);
      await patchSessionMeta(id, { snapshot: snap });
    } catch (e) {
      showError(e);
      return;
    }
  }
  if (useChangesOffer.getState().offer?.id === id) useChangesOffer.setState({ offer: null });
  activateSession(id);
  setCompareBase(root, sinceBase(snap));
  showTool(root, "changes");
}

const pending = new Set<number>();
const failed = new Set<string>();

/** Snapshots for new agent runs; drops the offer once its agent works again. Called per status poll. */
export function onAgentStatuses(statuses: Record<number, AgentStatus>) {
  const offer = useChangesOffer.getState().offer;
  if (offer && statuses[offer.id]?.state === "working") useChangesOffer.setState({ offer: null });
  // One window writes the snapshots; the meta reaches the others through the daemon.
  if (!isLeader()) return;
  const s = useStore.getState();
  for (const [key, c] of Object.entries(statuses)) {
    const id = Number(key);
    const x = s.sessions[id];
    const root = gitRoot(x);
    const tag = `${id}:${c.sessionId}`;
    if (!x || !root || pending.has(id) || failed.has(tag) || !agentSnapshotDue(x.meta, c.sessionId)) continue;
    pending.add(id);
    void api
      .sessionSnapshot(root)
      .then((snap) => patchSessionMeta(id, { agentSnapshot: { ...snap, agent: c.sessionId } }))
      .catch(() => failed.add(tag))
      .finally(() => pending.delete(id));
  }
}

/** After an agent finished: offer its changes if it changed anything. */
export async function offerChanges(id: number) {
  if (!isLeader()) return;
  const x = useStore.getState().sessions[id];
  const root = gitRoot(x);
  const snap = pickSnapshot(x?.meta)?.snap;
  if (!root || !snap) return;
  try {
    const r = await api.changesSince(root, snap.tree);
    const count = new Set(r.changes.map((c) => c.rel)).size;
    if (count) useChangesOffer.setState({ offer: { id, count } });
  } catch {
    /* snapshot pruned or not a repository any more: nothing to offer */
  }
}

/** Context menu of a terminal (tab or sidebar row). */
export function openSessionMenu(e: React.MouseEvent, id: number) {
  const x = useStore.getState().sessions[id];
  if (!x) return;
  openMenu(e, [
    x.meta?.minimized
      ? { label: t("term.restore"), run: () => activateSession(id) }
      : { label: t("term.minimize"), run: () => minimizeSession(id) },
    ...(canShowChanges(x) ? [{ label: t("since.show"), run: () => void showSessionChanges(id) }] : []),
  ]);
}
