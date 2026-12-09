// Subagents of the Claude Code sessions in our terminals, polled from their transcripts
// (`claude_subagents`, see src-tauri/src/subagents.rs). Only sessions shown in the sidebar
// (project expanded) and those with an open subagent tab are polled.

import { create } from "zustand";
import { api, type SubagentInfo } from "./api";
import { ORPHAN, findWorktree, groupOf, useStore } from "./store";

const POLL_MS = 3000;

interface SubagentState {
  /** By Claude session id. */
  bySession: Record<string, SubagentInfo[]>;
  /** Terminal session id → show the folded list / old finished ones too. */
  expanded: Record<number, boolean>;
  showOld: Record<number, boolean>;
}

export const useSubagents = create<SubagentState>(() => ({ bySession: {}, expanded: {}, showOld: {} }));

const EMPTY: SubagentInfo[] = [];
/** Stable empty list for selectors (zustand v5 needs stable values). */
export const subagentsOf = (s: SubagentState, sessionId: string | undefined) =>
  (sessionId && s.bySession[sessionId]) || EMPTY;

export function toggleExpanded(id: number) {
  useSubagents.setState((s) => ({ expanded: { ...s.expanded, [id]: !s.expanded[id] } }));
}

export function toggleShowOld(id: number) {
  useSubagents.setState((s) => ({ showOld: { ...s.showOld, [id]: !s.showOld[id] } }));
}

/** Open subagent tabs keep their session polled; counted, as two windows or tabs may share one. */
const watched = new Map<string, number>();

export function watchSession(sessionId: string): () => void {
  watched.set(sessionId, (watched.get(sessionId) ?? 0) + 1);
  if (!useSubagents.getState().bySession[sessionId]) void pollOne(sessionId);
  return () => {
    const n = (watched.get(sessionId) ?? 1) - 1;
    if (n > 0) watched.set(sessionId, n);
    else watched.delete(sessionId);
  };
}

function wanted(): Set<string> {
  const s = useStore.getState();
  const out = new Set(watched.keys());
  for (const x of Object.values(s.sessions)) {
    const c = s.agents[x.id];
    if (!x.alive || c?.agent !== "claude") continue;
    const root = groupOf(x, s);
    const project = root === ORPHAN ? undefined : findWorktree(root, s)?.project.id;
    if (!project || !s.collapsed[project]) out.add(c.sessionId);
  }
  return out;
}

async function pollOne(sessionId: string) {
  const list = await api.claudeSubagents(sessionId).catch(() => EMPTY);
  const prev = useSubagents.getState().bySession[sessionId];
  if (prev && JSON.stringify(prev) === JSON.stringify(list)) return;
  useSubagents.setState((s) => ({ bySession: { ...s.bySession, [sessionId]: list } }));
}

async function poll() {
  if (document.hidden) return;
  const ids = wanted();
  await Promise.all([...ids].map(pollOne));
  const cur = useSubagents.getState().bySession;
  const gone = Object.keys(cur).filter((k) => !ids.has(k));
  if (gone.length)
    useSubagents.setState((s) => {
      const bySession = { ...s.bySession };
      for (const k of gone) delete bySession[k];
      return { bySession };
    });
}

export function startSubagentPolling(): () => void {
  const timer = window.setInterval(() => void poll(), POLL_MS);
  void poll();
  return () => window.clearInterval(timer);
}
