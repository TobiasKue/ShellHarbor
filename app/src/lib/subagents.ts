// Pure logic for Claude Code subagents: sidebar rows, transcript items, tab keys.
import type { SubagentInfo, TranscriptEntry } from "../api";

/** Finished subagents leave the sidebar this long after their last activity (unless shown). */
export const HIDE_FINISHED_MS = 10 * 60_000;
/** More rows than this are folded into "N subagents". */
export const FOLD_ABOVE = 3;

export const isFinished = (a: SubagentInfo) => a.status !== "running";

export interface SidebarRows {
  /** Rows to list, running first, then the most recent. */
  rows: SubagentInfo[];
  /** Finished ones hidden because they are old. */
  hidden: number;
  running: number;
  /** Too many rows: show a "N subagents" line that expands them. */
  fold: boolean;
}

export function sidebarRows(list: SubagentInfo[], now: number, showOld = false): SidebarRows {
  const running = list.filter((a) => !isFinished(a)).length;
  const visible = list.filter((a) => showOld || !isFinished(a) || now - a.lastActivity < HIDE_FINISHED_MS);
  const rows = [...visible].sort(
    (a, b) =>
      Number(isFinished(a)) - Number(isFinished(b)) || b.started - a.started || (a.agentId < b.agentId ? -1 : 1),
  );
  return { rows, hidden: list.length - visible.length, running, fold: rows.length > FOLD_ABOVE };
}

/** Running time so far, or until the last activity once finished. */
export function elapsedMs(a: SubagentInfo, now: number): number {
  return Math.max(0, (isFinished(a) ? a.lastActivity : now) - a.started);
}

/** "42 s", "3 min", "1 h 5 min". */
export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

// ---------- dock tabs ----------

const PREFIX = "sub:";
export const isSub = (tab: string) => tab.startsWith(PREFIX);

/** Tab key of a subagent: `sub:<claude session id>:<agent id>` (both without colons). */
export function subTab(sessionId: string, agentId: string): string {
  return `${PREFIX}${sessionId}:${agentId}`;
}

export function parseSubTab(tab: string): { sessionId: string; agentId: string } | null {
  if (!isSub(tab)) return null;
  const [sessionId, agentId, ...rest] = tab.slice(PREFIX.length).split(":");
  return sessionId && agentId && !rest.length ? { sessionId, agentId } : null;
}

// ---------- transcript ----------

export type Item =
  | { kind: "prompt" | "text"; text: string; ts: string; final?: boolean }
  | {
      kind: "tool";
      id: string;
      name: string;
      arg: string;
      input: string;
      ts: string;
      result?: { text: string; error: boolean; truncated: boolean };
    };

/**
 * Appends transcript entries to the items shown: tool results join their call (by id),
 * results without a known call are dropped. Returns a new array; `items` is not changed.
 */
export function addEntries(items: Item[], entries: TranscriptEntry[]): Item[] {
  const out = [...items];
  const tools = new Map<string, number>();
  out.forEach((x, i) => x.kind === "tool" && tools.set(x.id, i));
  for (const e of entries) {
    if (e.kind === "result") {
      const i = tools.get(e.id);
      if (i === undefined) continue;
      const call = out[i];
      if (call.kind === "tool") out[i] = { ...call, result: { text: e.text, error: e.error, truncated: e.truncated } };
    } else if (e.kind === "tool") {
      tools.set(e.id, out.length);
      out.push({ ...e });
    } else out.push({ ...e });
  }
  return out;
}

/** Marks the last assistant text as the final report once the subagent has finished. */
export function markFinal(items: Item[], finished: boolean): Item[] {
  if (!finished) return items;
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i];
    if (x.kind === "text") return items.map((y, j) => (j === i ? { ...x, final: true } : y));
    if (x.kind === "prompt") break;
  }
  return items;
}

/** Running subagents of a Claude session, for the status text ("2 subagents running"). */
export function runningCount(list: SubagentInfo[] | undefined): number {
  return list?.filter((a) => !isFinished(a)).length ?? 0;
}
