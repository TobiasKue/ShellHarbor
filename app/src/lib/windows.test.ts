import { describe, expect, it } from "vitest";
import { makeGroup, makeSplit } from "./layout";
import { isMine, leaderOf, parseRecords, shownTabs, windowsToRestore, withSelection, withoutWindow } from "./windows";

describe("shown tabs", () => {
  it("lists active terminal and browser tabs, not tools or docs", () => {
    const n = makeSplit("row", [
      makeGroup(["tool:files"]),
      makeGroup(["term:1", "term:2"], "term:2"),
      makeGroup(["doc:a", "web:w1"], "web:w1"),
      makeGroup(["doc:b"]),
    ]);
    expect(shownTabs(n)).toEqual(["term:2", "web:w1"]);
  });

  it("lists every terminal of a grid", () => {
    const g = { ...makeGroup(["term:1", "web:w1", "term:2"], "term:1"), mode: "grid" as const };
    expect(shownTabs(g)).toEqual(["term:1", "term:2"]);
    expect(shownTabs({ ...g, active: "web:w1" })).toEqual(["web:w1"]);
    expect(shownTabs(makeGroup([]))).toEqual([]);
  });
});

describe("ownership and leader", () => {
  it("treats unclaimed tabs as own", () => {
    expect(isMine({}, "term:1", "main-2")).toBe(true);
    expect(isMine({ "term:1": "main-2" }, "term:1", "main-2")).toBe(true);
    expect(isMine({ "term:1": "main" }, "term:1", "main-2")).toBe(false);
  });

  it("prefers main, then the lowest number", () => {
    expect(leaderOf(["main-3", "main", "main-2"])).toBe("main");
    expect(leaderOf(["main-10", "main-3"])).toBe("main-3");
    expect(leaderOf([])).toBeUndefined();
  });
});

describe("window records", () => {
  it("keeps a selection per window and restores the others", () => {
    let r = withSelection({}, "main", "/a");
    r = withSelection(r, "main-2", "/b");
    expect(r).toEqual({ main: { selectedWorktree: "/a" }, "main-2": { selectedWorktree: "/b" } });
    expect(windowsToRestore({ ...r, "web-x": { selectedWorktree: null } })).toEqual(["main-2"]);
    expect(withoutWindow(r, "main-2")).toEqual({ main: { selectedWorktree: "/a" } });
  });

  it("survives broken storage", () => {
    expect(parseRecords(null)).toEqual({});
    expect(parseRecords("[1]")).toEqual({});
    expect(parseRecords("{oops")).toEqual({});
  });
});
