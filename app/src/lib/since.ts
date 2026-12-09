// "What did this session change?": snapshot references in session meta and the compare base
// of the Changes panel that shows them.

/** A snapshot of the worktree's working state (a git tree, see `src-tauri/src/snapshot.rs`). */
export interface SnapshotRef {
  tree: string;
  /** Unix time in milliseconds. */
  at: number;
  /** Agent session the snapshot was taken for (e.g. the Claude session id). */
  agent?: string;
}

export interface SnapshotMeta {
  /** Taken when the terminal was opened (or first asked for, for older terminals). */
  snapshot?: SnapshotRef;
  /** Taken when an agent run started in the terminal. */
  agentSnapshot?: SnapshotRef;
}

const PREFIX = "@since:";

/** Compare base value of the Changes panel for "changes since this snapshot". */
export function sinceBase(s: Pick<SnapshotRef, "tree" | "at">): string {
  return `${PREFIX}${s.tree}:${s.at}`;
}

export function parseSince(base: string | null | undefined): { tree: string; at: number } | null {
  if (!base?.startsWith(PREFIX)) return null;
  const [tree, at] = base.slice(PREFIX.length).split(":");
  return /^[0-9a-f]{7,64}$/.test(tree ?? "") && /^\d+$/.test(at ?? "") ? { tree, at: Number(at) } : null;
}

/** The snapshot to compare with: the latest agent run if there was one, else the terminal start. */
export function pickSnapshot(meta: SnapshotMeta | undefined): { snap: SnapshotRef; kind: "agent" | "session" } | null {
  if (meta?.agentSnapshot) return { snap: meta.agentSnapshot, kind: "agent" };
  if (meta?.snapshot) return { snap: meta.snapshot, kind: "session" };
  return null;
}

/** A new agent run (different agent session id) needs its own snapshot. */
export function agentSnapshotDue(meta: SnapshotMeta | undefined, agent: string | undefined): boolean {
  return !!agent && meta?.agentSnapshot?.agent !== agent;
}
