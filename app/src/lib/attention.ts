// "Jump to the next waiting session": which terminal comes next. Provider-neutral, so any agent
// status (Claude Code, Codex CLI …) can feed in by mapping its sessions to candidates.

/** Why a session needs the user: `waiting` (an agent asks), `done` (finished while unseen). */
export type AttentionState = "waiting" | "done";

export interface AttentionCandidate<K = number> {
  sessionId: K;
  /** Anything else (working, idle, null …) is not a candidate. */
  state: AttentionState | string | null | undefined;
  /** Since when the session is in this state (any monotonic unit); oldest goes first. */
  since?: number;
}

const RANK: Record<AttentionState, number> = { waiting: 0, done: 1 };

/**
 * The order in which sessions are visited: waiting before done, within each the oldest `since`
 * first; sessions without a timestamp follow those with one. Ties keep the input (sidebar) order.
 */
export function attentionOrder<K>(list: readonly AttentionCandidate<K>[]): K[] {
  return list
    .map((c, i) => ({ c, i, rank: RANK[c.state as AttentionState] }))
    .filter((x) => x.rank !== undefined)
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.c.since ?? Number.POSITIVE_INFINITY) - (b.c.since ?? Number.POSITIVE_INFINITY) ||
        a.i - b.i,
    )
    .map((x) => x.c.sessionId);
}

/**
 * The session to jump to: the one after `current` in `attentionOrder` (wrapping around), or the
 * first if `current` is not a candidate. Null if nothing needs the user, or only `current` does.
 */
export function nextAttention<K>(list: readonly AttentionCandidate<K>[], current: K | null | undefined): K | null {
  const order = attentionOrder(list);
  const at = current === null || current === undefined ? -1 : order.indexOf(current);
  if (at < 0) return order[0] ?? null;
  if (order.length === 1) return null;
  return order[(at + 1) % order.length];
}

/**
 * Merges several providers' views of the same sessions: per session the most urgent state wins
 * (waiting over done), and of equal states the older `since`. Order follows the first mention.
 */
export function mergeCandidates<K>(...lists: readonly AttentionCandidate<K>[][]): AttentionCandidate<K>[] {
  const out = new Map<K, AttentionCandidate<K>>();
  for (const c of lists.flat()) {
    const rank = RANK[c.state as AttentionState];
    if (rank === undefined) continue;
    const prev = out.get(c.sessionId);
    if (!prev) {
      out.set(c.sessionId, c);
      continue;
    }
    const prevRank = RANK[prev.state as AttentionState];
    const older = (c.since ?? Number.POSITIVE_INFINITY) < (prev.since ?? Number.POSITIVE_INFINITY);
    if (rank < prevRank || (rank === prevRank && older)) out.set(c.sessionId, c);
  }
  return [...out.values()];
}
