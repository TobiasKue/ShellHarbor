// Pure operations on the dock layout tree: splits of tab groups.
// Every function returns a new tree (or the same object when nothing changed).

import { isSub } from "./subagents";

export type Dir = "row" | "col";
export type Edge = "left" | "right" | "top" | "bottom";

export interface Group {
  kind: "group";
  id: string;
  tabs: string[];
  active: string | null;
  mode?: "tabs" | "grid";
  /** From a template: where terminals or docs go; such a group stays when empty. */
  role?: "terms" | "docs";
}

export interface Split {
  kind: "split";
  id: string;
  dir: Dir;
  children: LNode[];
  sizes: number[];
}

export type LNode = Group | Split;

export type Drop = { group: string; zone: "center" | Edge } | { group: string; zone: "index"; index: number };

let seq = 0;
export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;
}

export function makeGroup(tabs: string[], active: string | null = tabs[0] ?? null): Group {
  return { kind: "group", id: newId("g"), tabs, active };
}

export function makeSplit(dir: Dir, children: LNode[], sizes?: number[]): Split {
  return { kind: "split", id: newId("s"), dir, children, sizes: sizes ?? children.map(() => 1 / children.length) };
}

/** All groups in depth-first order (left to right, top to bottom). */
export function groupsOf(n: LNode): Group[] {
  return n.kind === "group" ? [n] : n.children.flatMap(groupsOf);
}

export function allTabs(n: LNode): string[] {
  return groupsOf(n).flatMap((g) => g.tabs);
}

export function findGroup(n: LNode, id: string): Group | undefined {
  return groupsOf(n).find((g) => g.id === id);
}

export function groupOfTab(n: LNode, tab: string): Group | undefined {
  return groupsOf(n).find((g) => g.tabs.includes(tab));
}

/** Share of the whole area per group id. */
export function areas(n: LNode, share = 1, out: Record<string, number> = {}): Record<string, number> {
  if (n.kind === "group") out[n.id] = share;
  else n.children.forEach((c, i) => areas(c, share * n.sizes[i], out));
  return out;
}

function mapGroups(n: LNode, fn: (g: Group) => Group): LNode {
  if (n.kind === "group") return fn(n);
  let changed = false;
  const children = n.children.map((c) => {
    const r = mapGroups(c, fn);
    if (r !== c) changed = true;
    return r;
  });
  return changed ? { ...n, children } : n;
}

function updateGroup(n: LNode, id: string, fn: (g: Group) => Group): LNode {
  return mapGroups(n, (g) => (g.id === id ? fn(g) : g));
}

/**
 * Removes empty groups (keeping one if all are empty), collapses splits with one child,
 * merges nested splits of the same direction and makes sizes sum to 1.
 */
export function normalize(n: LNode): LNode {
  const r = prune(n);
  return r ?? (n.kind === "group" ? n : { ...makeGroup([]), id: groupsOf(n)[0]?.id ?? newId("g") });
}

function prune(n: LNode): LNode | null {
  if (n.kind === "group") {
    if (!n.tabs.length) return n.role ? (n.active === null ? n : { ...n, active: null }) : null;
    const active = n.active && n.tabs.includes(n.active) ? n.active : n.tabs[0];
    return active === n.active ? n : { ...n, active };
  }
  const children: LNode[] = [];
  const sizes: number[] = [];
  n.children.forEach((c, i) => {
    const r = prune(c);
    if (!r) return;
    if (r.kind === "split" && r.dir === n.dir) {
      r.children.forEach((cc, j) => {
        children.push(cc);
        sizes.push(n.sizes[i] * r.sizes[j]);
      });
    } else {
      children.push(r);
      sizes.push(n.sizes[i]);
    }
  });
  if (!children.length) return null;
  if (children.length === 1) return children[0];
  const sum = sizes.reduce((a, b) => a + b, 0) || 1;
  const norm = sizes.map((s) => s / sum);
  const same =
    children.length === n.children.length &&
    children.every((c, i) => c === n.children[i]) &&
    norm.every((s, i) => Math.abs(s - n.sizes[i]) < 1e-9);
  return same ? n : { ...n, children, sizes: norm };
}

/** Adds `tab` to a group (moving it from elsewhere) at `index` (default: end). */
export function insertTab(n: LNode, groupId: string, tab: string, index?: number, activate = true): LNode {
  const src = groupOfTab(n, tab);
  if (src?.id === groupId && index === undefined) {
    return activate ? setActive(n, tab) : n;
  }
  let t = src ? removeFromGroup(n, src.id, tab) : n;
  if (src?.id === groupId && index !== undefined && src.tabs.indexOf(tab) < index) index--;
  t = updateGroup(t, groupId, (g) => {
    const tabs = [...g.tabs];
    tabs.splice(index === undefined ? tabs.length : Math.max(0, Math.min(index, tabs.length)), 0, tab);
    return { ...g, tabs, active: activate || !g.active ? tab : g.active };
  });
  return normalize(t);
}

function removeFromGroup(n: LNode, groupId: string, tab: string): LNode {
  return updateGroup(n, groupId, (g) => {
    const idx = g.tabs.indexOf(tab);
    if (idx < 0) return g;
    const tabs = g.tabs.filter((x) => x !== tab);
    const active = g.active === tab ? (tabs[Math.max(0, idx - 1)] ?? null) : g.active;
    return { ...g, tabs, active };
  });
}

/** Gives `from` the name `to` in place (a preview tab replaced by the next preview). */
export function renameTab(n: LNode, from: string, to: string): LNode {
  const g = groupOfTab(n, from);
  if (!g || groupOfTab(n, to)) return n;
  return updateGroup(n, g.id, (x) => ({
    ...x,
    tabs: x.tabs.map((t) => (t === from ? to : t)),
    active: x.active === from ? to : x.active,
  }));
}

/** Removes the tab wherever it is; empty groups disappear. */
export function removeTab(n: LNode, tab: string): LNode {
  const g = groupOfTab(n, tab);
  return g ? normalize(removeFromGroup(n, g.id, tab)) : n;
}

export function setActive(n: LNode, tab: string): LNode {
  const g = groupOfTab(n, tab);
  if (!g || g.active === tab) return n;
  return updateGroup(n, g.id, (x) => ({ ...x, active: tab }));
}

export function setMode(n: LNode, groupId: string, mode: "tabs" | "grid"): LNode {
  return updateGroup(n, groupId, (g) => (g.mode === mode ? g : { ...g, mode }));
}

export function setSizes(n: LNode, splitId: string, sizes: number[]): LNode {
  if (n.kind === "group") return n;
  if (n.id === splitId) return { ...n, sizes };
  let changed = false;
  const children = n.children.map((c) => {
    const r = setSizes(c, splitId, sizes);
    if (r !== c) changed = true;
    return r;
  });
  return changed ? { ...n, children } : n;
}

/** Places `add` next to the node `targetId` (a group or split) on `edge`; `share` is its size. */
export function splitAt(n: LNode, targetId: string, edge: Edge, add: LNode, share = 0.5): LNode {
  const dir: Dir = edge === "left" || edge === "right" ? "row" : "col";
  const before = edge === "left" || edge === "top";
  const rec = (x: LNode): LNode => {
    if (x.id === targetId) {
      return makeSplit(dir, before ? [add, x] : [x, add], before ? [share, 1 - share] : [1 - share, share]);
    }
    if (x.kind === "group") return x;
    let changed = false;
    const children = x.children.map((c) => {
      const r = rec(c);
      if (r !== c) changed = true;
      return r;
    });
    return changed ? { ...x, children } : x;
  };
  return normalize(rec(n));
}

/** Drag & drop: moves (or inserts) `tab` according to the drop target. */
export function moveTab(n: LNode, tab: string, drop: Drop): LNode {
  const src = groupOfTab(n, tab);
  if (!findGroup(n, drop.group)) return n;
  if (drop.zone === "center") return insertTab(n, drop.group, tab);
  if (drop.zone === "index") return insertTab(n, drop.group, tab, drop.index);
  if (src?.id === drop.group && src.tabs.length === 1) return n;
  const t = src ? removeFromGroup(n, src.id, tab) : n;
  // The target group keeps its tabs, so it survives removal; split it after pruning.
  return splitAt(normalize(t), drop.group, drop.zone, makeGroup([tab]));
}

/** Where a drop at (x, y) inside a w×h group body lands: an edge quarter or the center. */
export function dropZone(x: number, y: number, w: number, h: number): "center" | Edge {
  const d: [Edge, number][] = [
    ["left", x / w],
    ["right", 1 - x / w],
    ["top", y / h],
    ["bottom", 1 - y / h],
  ];
  const [edge, dist] = d.reduce((a, b) => (b[1] < a[1] ? b : a));
  return dist < 0.25 ? edge : "center";
}

// ---------- defaults and reconciliation ----------

export const isTerm = (t: string) => t.startsWith("term:");
export const isDoc = (t: string) => t.startsWith("doc:");
export const isTool = (t: string) => t.startsWith("tool:");
export const isWeb = (t: string) => t.startsWith("web:");
export { isSub };
/** Viewer-like tabs that live with the docs: browsers and subagent transcripts. */
const isDocLike = (t: string) => isDoc(t) || isWeb(t) || isSub(t);

/** Tools left (≈26 %), terminals (≈45 %), docs (≈35 %); empty groups are dropped. */
export function defaultLayout(tools: string[], terms: string[], docs: string[]): LNode {
  // Tools keep about a quarter; terminals and docs share the rest 45 : 35 (or alone).
  const t = terms.length ? 0.45 : 0;
  const d = docs.length ? 0.35 : 0;
  const rest = tools.length ? 0.74 : 1;
  const sizes = [0.26, t && (rest * t) / (t + d), d && (rest * d) / (t + d)];
  return normalize(makeSplit("row", [makeGroup(tools), makeGroup(terms), makeGroup(docs)], sizes));
}

function groupWith(n: LNode, pred: (t: string) => boolean): Group | undefined {
  return groupsOf(n).find((g) => g.tabs.some(pred));
}

/** Adds tabs in a new group right of the terminals (or right of everything): the doc default. */
export function placeDocGroup(n: LNode, tabs: string[]): LNode {
  if (!tabs.length) return n;
  const empties = groupsOf(n).filter((g) => !g.tabs.length && g.role !== "terms");
  const empty = empties.find((g) => g.role === "docs") ?? empties[0];
  if (empty) return normalize(updateGroup(n, empty.id, (g) => ({ ...g, tabs, active: tabs[tabs.length - 1] })));
  const terms = groupWith(n, isTerm);
  const g = makeGroup(tabs, tabs[tabs.length - 1]);
  return terms ? splitAt(n, terms.id, "right", g, 0.45) : splitAt(n, n.id, "right", g, 0.4);
}

/** Adds tabs in a new group at the left edge: the tool default. */
export function placeToolGroup(n: LNode, tabs: string[]): LNode {
  if (!tabs.length) return n;
  const empty = groupsOf(n).find((g) => !g.tabs.length && !g.role);
  if (empty) return normalize(updateGroup(n, empty.id, (g) => ({ ...g, tabs, active: tabs[0] })));
  return splitAt(n, n.id, "left", makeGroup(tabs), 0.26);
}

export interface ReconcileInput {
  terms: string[];
  docs: string[];
  /** False while docs are hidden (⌘E): missing docs are then not added. */
  addDocs: boolean;
  /** Group of the last active terminal / doc, if known. */
  termGroup?: string;
  docGroup?: string;
}

/**
 * Brings the tree in line with existing terminals and docs: drops tabs of things that are
 * gone and adds missing ones where they belong.
 */
export function reconcile(n: LNode, inp: ReconcileInput): LNode {
  const terms = new Set(inp.terms);
  const docs = new Set(inp.docs);
  const present = new Set(allTabs(n));
  const gone = [...present].filter((t) => (isTerm(t) && !terms.has(t)) || (isDoc(t) && !docs.has(t)));
  let t = n;
  for (const tab of gone) t = removeTab(t, tab);

  const newTerms = inp.terms.filter((x) => !present.has(x));
  if (newTerms.length) {
    const target =
      (inp.termGroup && findGroup(t, inp.termGroup)) ||
      groupWith(t, isTerm) ||
      groupsOf(t).find((g) => g.role === "terms") ||
      groupsOf(t).find((g) => !g.tabs.length && !g.role);
    if (target) {
      for (const x of newTerms) t = insertTab(t, target.id, x, undefined, false);
    } else {
      // No terminal group: a new one left of the docs, else right of everything.
      const g = makeGroup(newTerms);
      const docGroup = groupWith(t, isDocLike);
      t = docGroup ? splitAt(t, docGroup.id, "left", g, 0.55) : splitAt(t, t.id, "right", g, 0.75);
    }
  }

  const newDocs = inp.addDocs ? inp.docs.filter((x) => !present.has(x)) : [];
  if (newDocs.length) {
    const target =
      (inp.docGroup && findGroup(t, inp.docGroup)) || groupWith(t, isDoc) || groupsOf(t).find((g) => g.role === "docs");
    if (target) for (const x of newDocs) t = insertTab(t, target.id, x, undefined, false);
    else t = placeDocGroup(t, newDocs);
  }
  return t;
}

// ---------- hiding and restoring kinds of tabs (⌘B / ⌘E) ----------

export interface Stashed {
  tab: string;
  group: string;
  index: number;
  /** Other tabs of the group that stayed visible. */
  anchors: string[];
}

export function hideTabs(n: LNode, pred: (t: string) => boolean): { node: LNode; stash: Stashed[] } {
  const stash: Stashed[] = [];
  for (const g of groupsOf(n)) {
    const anchors = g.tabs.filter((t) => !pred(t));
    g.tabs.forEach((tab, index) => pred(tab) && stash.push({ tab, group: g.id, index, anchors }));
  }
  let t = n;
  for (const s of stash) t = removeTab(t, s.tab);
  return { node: t, stash };
}

/** Puts stashed tabs back where they were; tabs whose group is gone get a new group via `place`. */
export function restoreTabs(
  n: LNode,
  stash: Stashed[],
  place: (n: LNode, tabs: string[]) => LNode,
  keep: (t: string) => boolean = () => true,
): LNode {
  let t = n;
  const homeless = new Map<string, string[]>();
  for (const s of stash) {
    if (!keep(s.tab) || groupOfTab(t, s.tab)) continue;
    const g = findGroup(t, s.group) ?? s.anchors.map((a) => groupOfTab(t, a)).find(Boolean);
    if (g) t = insertTab(t, g.id, s.tab, findGroup(t, s.group) ? s.index : undefined, false);
    else homeless.set(s.group, [...(homeless.get(s.group) ?? []), s.tab]);
  }
  for (const tabs of homeless.values()) t = place(t, tabs);
  return t;
}

/** Next/previous tab of a group. */
export function cycle(g: Group, delta: number): string | null {
  if (!g.tabs.length) return null;
  const i = g.active ? g.tabs.indexOf(g.active) : 0;
  return g.tabs[(i + delta + g.tabs.length) % g.tabs.length];
}

// ---------- default layout template ----------

/**
 * A worktree's layout as a template for others: tools stay where they are, groups that held
 * terminals or docs/browsers become empty placeholder groups (`role`), sizes are kept.
 */
export function toTemplate(n: LNode): LNode {
  const conv = (x: LNode): LNode => {
    if (x.kind === "split") return { ...x, id: newId("s"), children: x.children.map(conv) };
    const tools = x.tabs.filter(isTool);
    const role = x.tabs.some(isTerm) ? "terms" : x.tabs.some(isDocLike) ? "docs" : undefined;
    const g: Group = {
      kind: "group",
      id: newId("g"),
      tabs: tools,
      active: tools.includes(x.active ?? "") ? x.active : (tools[0] ?? null),
    };
    if (x.mode) g.mode = x.mode;
    if (role) g.role = role;
    return g;
  };
  return normalize(conv(n));
}

/** Fills a template: terminals into the first `terms` group, docs into the first `docs` group. */
export function fromTemplate(tpl: LNode, tools: string[], terms: string[], docs: string[]): LNode {
  const have = new Set(tools);
  let termsLeft = terms;
  let docsLeft = docs;
  const conv = (x: LNode): LNode => {
    if (x.kind === "split") return { ...x, id: newId("s"), children: x.children.map(conv) };
    let tabs = x.tabs.filter((t) => !isTool(t) || have.has(t));
    if (x.role === "terms" && termsLeft.length) [tabs, termsLeft] = [[...tabs, ...termsLeft], []];
    if (x.role === "docs" && docsLeft.length) [tabs, docsLeft] = [[...tabs, ...docsLeft], []];
    const active = tabs.includes(x.active ?? "") ? x.active : (tabs[0] ?? null);
    return { ...x, id: newId("g"), tabs, active };
  };
  let t = conv(tpl);
  // Tools the template does not show, and things it has no place for, go where the default would put them.
  const missingTools = tools.filter((x) => !allTabs(t).includes(x));
  if (missingTools.length) t = placeToolGroup(t, missingTools);
  t = reconcile(t, { terms, docs, addDocs: true });
  return normalize(t);
}
