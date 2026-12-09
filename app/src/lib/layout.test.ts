import { describe, expect, it } from "vitest";
import {
  allTabs,
  defaultLayout,
  dropZone,
  fromTemplate,
  groupOfTab,
  groupsOf,
  hideTabs,
  insertTab,
  isTool,
  makeGroup,
  makeSplit,
  moveTab,
  normalize,
  placeToolGroup,
  reconcile,
  removeTab,
  restoreTabs,
  toTemplate,
  type LNode,
  type Split,
} from "./layout";

const TOOLS = ["tool:files", "tool:changes"];
const shape = (n: LNode): unknown =>
  n.kind === "group" ? n.tabs : { [n.dir]: n.children.map(shape), sizes: n.sizes.map((s) => +s.toFixed(3)) };

describe("default layout", () => {
  it("has tools, terminals and docs side by side", () => {
    const n = defaultLayout(TOOLS, ["term:1", "term:2"], ["doc:a"]);
    expect(shape(n)).toEqual({ row: [TOOLS, ["term:1", "term:2"], ["doc:a"]], sizes: [0.26, 0.416, 0.324] });
  });

  it("drops empty groups and keeps one when everything is empty", () => {
    expect(shape(defaultLayout(TOOLS, ["term:1"], []))).toEqual({ row: [TOOLS, ["term:1"]], sizes: [0.26, 0.74] });
    const empty = defaultLayout([], [], []);
    expect(empty.kind).toBe("group");
    expect(allTabs(empty)).toEqual([]);
  });
});

describe("insert and move", () => {
  it("inserts a tab at a position and activates it", () => {
    const g = makeGroup(["a", "b"]);
    const n = insertTab(g, g.id, "c", 1);
    expect(n.kind === "group" && [n.tabs, n.active]).toEqual([["a", "c", "b"], "c"]);
  });

  it("moves a tab between groups and removes the emptied group", () => {
    const n = defaultLayout(TOOLS, ["term:1"], ["doc:a"]);
    const docs = groupOfTab(n, "doc:a")!;
    const m = moveTab(n, "term:1", { group: docs.id, zone: "center" });
    expect(shape(m)).toEqual({ row: [TOOLS, ["doc:a", "term:1"]], sizes: [0.445, 0.555] });
    expect(groupOfTab(m, "term:1")!.active).toBe("term:1");
  });

  it("reorders within the tab bar", () => {
    const g = makeGroup(["a", "b", "c"]);
    const n = moveTab(g, "a", { group: g.id, zone: "index", index: 3 });
    expect(allTabs(n)).toEqual(["b", "c", "a"]);
  });

  it("splits by an edge drop", () => {
    const n = defaultLayout([], ["term:1", "term:2"], []);
    const g = groupOfTab(n, "term:1")!;
    const m = moveTab(n, "term:2", { group: g.id, zone: "bottom" });
    expect(shape(m)).toEqual({ col: [["term:1"], ["term:2"]], sizes: [0.5, 0.5] });
  });

  it("merges an edge split into a parent split of the same direction", () => {
    const n = defaultLayout(TOOLS, ["term:1", "term:2"], []);
    const g = groupOfTab(n, "term:1")!;
    const m = moveTab(n, "term:2", { group: g.id, zone: "right" }) as Split;
    expect(m.dir).toBe("row");
    expect(m.children.map(shape)).toEqual([TOOLS, ["term:1"], ["term:2"]]);
  });

  it("ignores dropping the only tab of a group on its own edge", () => {
    const n = defaultLayout([], ["term:1"], []);
    expect(moveTab(n, "term:1", { group: n.id, zone: "left" })).toBe(n);
  });

  it("collapses splits when a group empties", () => {
    const n = makeSplit("row", [makeGroup(["a"]), makeSplit("col", [makeGroup(["b"]), makeGroup(["c"])])]);
    const m = removeTab(removeTab(n, "b"), "c");
    expect(m.kind).toBe("group");
    expect(allTabs(m)).toEqual(["a"]);
  });

  it("picks the neighbour as active tab after closing", () => {
    const g = { ...makeGroup(["a", "b", "c"]), active: "b" };
    const m = removeTab(g, "b");
    expect(m.kind === "group" && m.active).toBe("a");
  });

  it("normalizes nested splits of the same direction", () => {
    const inner = makeSplit("row", [makeGroup(["b"]), makeGroup(["c"])]);
    const n = normalize(makeSplit("row", [makeGroup(["a"]), inner]));
    expect(shape(n)).toEqual({ row: [["a"], ["b"], ["c"]], sizes: [0.5, 0.25, 0.25] });
  });
});

describe("drop zones", () => {
  it("uses quarter-size edges", () => {
    expect(dropZone(10, 50, 100, 100)).toBe("left");
    expect(dropZone(90, 50, 100, 100)).toBe("right");
    expect(dropZone(50, 5, 100, 100)).toBe("top");
    expect(dropZone(50, 80, 100, 100)).toBe("bottom");
    expect(dropZone(50, 50, 100, 100)).toBe("center");
  });
});

describe("reconcile", () => {
  it("removes gone terminals and docs and keeps tools and browsers", () => {
    const base = defaultLayout(TOOLS, ["term:1", "term:2"], ["doc:a"]);
    const n = insertTab(base, groupsOf(base)[0].id, "web:x");
    const m = reconcile(n, { terms: ["term:2"], docs: [], addDocs: true });
    expect(allTabs(m).sort()).toEqual(["term:2", "tool:changes", "tool:files", "web:x"].sort());
  });

  it("adds a new terminal to the group of the last active terminal", () => {
    let n = defaultLayout([], ["term:1", "term:2"], []);
    n = moveTab(n, "term:2", { group: n.id, zone: "right" });
    const g2 = groupOfTab(n, "term:2")!;
    const m = reconcile(n, { terms: ["term:1", "term:2", "term:3"], docs: [], addDocs: true, termGroup: g2.id });
    expect(groupOfTab(m, "term:3")!.id).toBe(g2.id);
    const m2 = reconcile(n, { terms: ["term:1", "term:2", "term:3"], docs: [], addDocs: true });
    expect(groupOfTab(m2, "term:3")!.id).toBe(groupOfTab(n, "term:1")!.id);
  });

  it("creates a terminal group when none exists", () => {
    const n = defaultLayout(TOOLS, [], []);
    const m = reconcile(n, { terms: ["term:1"], docs: [], addDocs: true });
    expect(shape(m)).toEqual({ row: [TOOLS, ["term:1"]], sizes: [0.25, 0.75] });
  });

  it("puts new docs next to existing docs, else right of the terminals", () => {
    const n = defaultLayout(TOOLS, ["term:1"], []);
    const m = reconcile(n, { terms: ["term:1"], docs: ["doc:a"], addDocs: true });
    expect((m as Split).children.map(shape)).toEqual([TOOLS, ["term:1"], ["doc:a"]]);
    const m2 = reconcile(m, { terms: ["term:1"], docs: ["doc:a", "doc:b"], addDocs: true });
    expect(groupOfTab(m2, "doc:b")!.id).toBe(groupOfTab(m, "doc:a")!.id);
  });

  it("does not add docs while hidden and returns the same tree when nothing changes", () => {
    const n = defaultLayout(TOOLS, ["term:1"], []);
    expect(reconcile(n, { terms: ["term:1"], docs: ["doc:a"], addDocs: false })).toBe(n);
  });
});

describe("hide and restore", () => {
  it("restores tools into their old group or a new left group", () => {
    const n = defaultLayout(TOOLS, ["term:1"], []);
    const { node, stash } = hideTabs(n, isTool);
    expect(allTabs(node)).toEqual(["term:1"]);
    const back = restoreTabs(node, stash, placeToolGroup);
    expect(shape(back)).toEqual({ row: [TOOLS, ["term:1"]], sizes: [0.26, 0.74] });
  });

  it("restores a tool next to its anchors", () => {
    const n = makeGroup(["term:1", "tool:files"]);
    const { node, stash } = hideTabs(n, isTool);
    const back = restoreTabs(node, stash, placeToolGroup);
    expect(allTabs(back)).toEqual(["term:1", "tool:files"]);
  });
});

describe("default layout template", () => {
  it("keeps tools and places terminals and docs into their former groups", () => {
    // Tools at the bottom, docs on top, terminals right.
    const cur = makeSplit(
      "col",
      [makeSplit("row", [makeGroup(["doc:a"]), makeGroup(["term:1", "term:2"])], [0.6, 0.4]), makeGroup(TOOLS)],
      [0.7, 0.3],
    );
    const tpl = toTemplate(cur);
    expect(allTabs(tpl)).toEqual(TOOLS);
    expect(groupsOf(tpl).map((g) => g.role ?? null)).toEqual(["docs", "terms", null]);

    const filled = fromTemplate(tpl, TOOLS, ["term:7"], []);
    expect(shape(filled)).toEqual({ col: [{ row: [[], ["term:7"]], sizes: [0.6, 0.4] }, TOOLS], sizes: [0.7, 0.3] });

    // A doc opened later lands in the kept docs group, a new terminal in the terminals group.
    const later = reconcile(filled, { terms: ["term:7", "term:8"], docs: ["doc:x"], addDocs: true });
    expect(shape(later)).toEqual({
      col: [{ row: [["doc:x"], ["term:7", "term:8"]], sizes: [0.6, 0.4] }, TOOLS],
      sizes: [0.7, 0.3],
    });
  });

  it("drops tools a worktree does not have and adds ones the template lacks", () => {
    const tpl = toTemplate(makeSplit("row", [makeGroup(TOOLS), makeGroup(["term:1"])], [0.3, 0.7]));
    expect(allTabs(fromTemplate(tpl, ["tool:files"], [], []))).toEqual(["tool:files"]);
    const noTools = toTemplate(makeGroup(["term:1"]));
    expect(allTabs(fromTemplate(noTools, ["tool:files"], ["term:2"], []))).toEqual(["tool:files", "term:2"]);
  });
});
