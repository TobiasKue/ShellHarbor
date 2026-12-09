import { describe, expect, it } from "vitest";
import type { SubagentInfo, TranscriptEntry } from "../api";
import {
  HIDE_FINISHED_MS,
  addEntries,
  elapsedMs,
  formatElapsed,
  markFinal,
  parseSubTab,
  runningCount,
  sidebarRows,
  subTab,
} from "./subagents";

const NOW = 1_000_000_000;

function agent(id: string, status: SubagentInfo["status"], started: number, lastActivity = started): SubagentInfo {
  return { agentId: id, description: `task ${id}`, agentType: "general-purpose", started, lastActivity, status };
}

describe("sidebarRows", () => {
  it("lists running first, hides old finished ones, folds many", () => {
    const list = [
      agent("old", "done", NOW - 3_600_000, NOW - HIDE_FINISHED_MS - 1),
      agent("recent", "done", NOW - 60_000, NOW - 30_000),
      agent("r1", "running", NOW - 50_000),
      agent("r2", "running", NOW - 10_000),
    ];
    const r = sidebarRows(list, NOW);
    expect(r.rows.map((a) => a.agentId)).toEqual(["r2", "r1", "recent"]);
    expect([r.hidden, r.running, r.fold]).toEqual([1, 2, false]);
    const all = sidebarRows(list, NOW, true);
    expect(all.rows.map((a) => a.agentId)).toEqual(["r2", "r1", "recent", "old"]);
    expect([all.hidden, all.fold]).toEqual([0, true]);
  });

  it("treats stale like finished", () => {
    expect(sidebarRows([agent("s", "stale", 0, 0)], NOW).hidden).toBe(1);
    expect(runningCount([agent("s", "stale", 0), agent("r", "running", 0)])).toBe(1);
    expect(runningCount(undefined)).toBe(0);
  });
});

describe("elapsed", () => {
  it("runs until now, or until the last activity once finished", () => {
    expect(elapsedMs(agent("r", "running", NOW - 5000), NOW)).toBe(5000);
    expect(elapsedMs(agent("d", "done", NOW - 9000, NOW - 4000), NOW)).toBe(5000);
  });
  it("formats", () => {
    expect(formatElapsed(42_400)).toBe("42 s");
    expect(formatElapsed(185_000)).toBe("3 min");
    expect(formatElapsed(3_900_000)).toBe("1 h 5 min");
  });
});

describe("tab keys", () => {
  it("round-trips and rejects other tabs", () => {
    expect(parseSubTab(subTab("s-1", "a2"))).toEqual({ sessionId: "s-1", agentId: "a2" });
    expect(parseSubTab("web:x")).toBeNull();
    expect(parseSubTab("sub:only")).toBeNull();
  });
});

describe("transcript items", () => {
  const entries: TranscriptEntry[] = [
    { kind: "prompt", text: "Fix it", ts: "t0" },
    { kind: "tool", id: "t1", name: "Read", arg: "a.rs", input: "{}", ts: "t1" },
    { kind: "result", id: "zz", text: "orphan", error: false, truncated: false, ts: "t2" },
  ];

  it("joins results to their calls across chunks", () => {
    const a = addEntries([], entries);
    expect(a.map((x) => x.kind)).toEqual(["prompt", "tool"]);
    const b = addEntries(a, [
      { kind: "result", id: "t1", text: "fn main", error: false, truncated: true, ts: "t3" },
      { kind: "text", text: "Done.", ts: "t4" },
    ]);
    expect(b[1]).toMatchObject({ kind: "tool", result: { text: "fn main", truncated: true } });
    expect(a[1]).not.toHaveProperty("result");
    expect(b).toHaveLength(3);
  });

  it("marks the last text as final report only when finished", () => {
    const items = addEntries([], [...entries, { kind: "text", text: "Report", ts: "t5" }]);
    expect(markFinal(items, false)).toBe(items);
    expect(markFinal(items, true)[2]).toMatchObject({ kind: "text", final: true });
    // A later prompt (follow-up message) without an answer yet: no final report.
    const pending = addEntries(items, [{ kind: "prompt", text: "And?", ts: "t6" }]);
    expect(markFinal(pending, true).some((x) => x.kind === "text" && x.final)).toBe(false);
  });
});
