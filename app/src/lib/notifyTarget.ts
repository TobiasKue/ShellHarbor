// What a desktop notification is about; a click on it opens that (see src-tauri/src/notifications.rs).

/** Same JSON as `notifications::Target` in the backend. */
export type NotifyTarget = { kind: "session"; id: number } | { kind: "worktree"; path: string };

/** Checks the payload of the `notification-open` event. */
export function parseTarget(v: unknown): NotifyTarget | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.kind === "session" && Number.isSafeInteger(o.id)) return { kind: "session", id: o.id as number };
  if (o.kind === "worktree" && typeof o.path === "string" && o.path) return { kind: "worktree", path: o.path };
  return null;
}

/** An automation run opens its session while that exists, else its worktree. */
export function runTarget(
  run: { session: number | null; worktree: string },
  sessionExists: (id: number) => boolean,
): NotifyTarget {
  return run.session !== null && sessionExists(run.session)
    ? { kind: "session", id: run.session }
    : { kind: "worktree", path: run.worktree };
}

export interface OpenActions {
  sessionExists: (id: number) => boolean;
  activateSession: (id: number) => void;
  focusTerminal: (id: number) => void;
  selectWorktree: (path: string) => void;
}

/** Shows the target: a session (worktree, tab, terminal focus) or a worktree. A session that is
 * gone opens nothing; the window is in front anyway. */
export function openTarget(t: NotifyTarget, a: OpenActions) {
  if (t.kind === "worktree") a.selectWorktree(t.path);
  else if (a.sessionExists(t.id)) {
    a.activateSession(t.id);
    a.focusTerminal(t.id);
  }
}
