import { describe, expect, it, vi } from "vitest";
import { openTarget, parseTarget, runTarget } from "./notifyTarget";

describe("parseTarget", () => {
  it("accepts sessions and worktrees", () => {
    expect(parseTarget({ kind: "session", id: 4 })).toEqual({ kind: "session", id: 4 });
    expect(parseTarget({ kind: "worktree", path: "/r/a" })).toEqual({ kind: "worktree", path: "/r/a" });
  });

  it("rejects anything else", () => {
    const bad = [
      null,
      "x",
      { kind: "session", id: "4" },
      { kind: "session", id: 1.5 },
      { kind: "worktree", path: "" },
      { kind: "tab" },
    ];
    for (const v of bad) expect(parseTarget(v)).toBeNull();
  });
});

describe("runTarget", () => {
  it("prefers the run's session while it exists", () => {
    const run = { session: 3, worktree: "/w" };
    expect(runTarget(run, () => true)).toEqual({ kind: "session", id: 3 });
    expect(runTarget(run, () => false)).toEqual({ kind: "worktree", path: "/w" });
    expect(runTarget({ session: null, worktree: "/w" }, () => true)).toEqual({ kind: "worktree", path: "/w" });
  });
});

describe("openTarget", () => {
  const actions = (exists: boolean) => ({
    sessionExists: () => exists,
    activateSession: vi.fn(),
    focusTerminal: vi.fn(),
    selectWorktree: vi.fn(),
  });

  it("activates and focuses a session", () => {
    const a = actions(true);
    openTarget({ kind: "session", id: 7 }, a);
    expect(a.activateSession).toHaveBeenCalledWith(7);
    expect(a.focusTerminal).toHaveBeenCalledWith(7);
    expect(a.selectWorktree).not.toHaveBeenCalled();
  });

  it("opens nothing for a session that is gone", () => {
    const a = actions(false);
    openTarget({ kind: "session", id: 7 }, a);
    expect(a.activateSession).not.toHaveBeenCalled();
    expect(a.focusTerminal).not.toHaveBeenCalled();
  });

  it("selects a worktree", () => {
    const a = actions(true);
    openTarget({ kind: "worktree", path: "/w" }, a);
    expect(a.selectWorktree).toHaveBeenCalledWith("/w");
  });
});
