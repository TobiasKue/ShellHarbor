// Dock layout per worktree: a tree of splits and tab groups (see lib/layout.ts), persisted.
// Tabs: `term:<id>`, `tool:<name>`, `doc:<viewer item key>`, `web:<id>`,
// `sub:<claude session id>:<agent id>` (subagent transcript, see lib/subagents.ts).

import { replacedPreview } from "./lib/previewTab";
import { create } from "zustand";
import * as L from "./lib/layout";
import { activateItem, useFiles } from "./files";
import { ORPHAN, activateSession, findWorktree, sessionsOf, useStore } from "./store";
import { share } from "./windows";
import { subTab } from "./lib/subagents";

export type Tool = "files" | "changes" | "review" | "search";
export const TOOLS: Tool[] = ["files", "changes", "review", "search"];

export interface WtLayout {
  root: L.LNode;
  stash: { tools?: L.Stashed[]; docs?: L.Stashed[] };
  docsHidden?: boolean;
  /** Group that last received a click or focus. */
  focused?: string;
  termGroup?: string;
  docGroup?: string;
}

interface Persisted {
  wt: Record<string, WtLayout>;
  web: Record<string, { url: string; root: string }>;
  /** Open subagent tabs by tab key: title (the subagent's description) and worktree. */
  subs?: Record<string, { title: string; root: string }>;
  /** Default layout for all worktrees, saved by the user (see lib/layout.ts toTemplate). */
  template?: L.LNode | null;
}

interface LayoutState extends Persisted {
  /** Tab being dragged, if any. */
  dragging: { root: string; tab: string } | null;
}

const KEY = "harbor.layout.v1";

function load(): Persisted {
  try {
    return { wt: {}, web: {}, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return { wt: {}, web: {} };
  }
}

export const useLayout = create<LayoutState>(() => ({ ...load(), dragging: null }));
const set = useLayout.setState;
const get = useLayout.getState;

// Shared by all windows: a worktree looks the same in each of them.
share(
  useLayout,
  KEY,
  (s) => ({ wt: s.wt, web: s.web, subs: s.subs ?? {}, template: s.template ?? null }),
  (s, p) => s.wt !== p.wt || s.web !== p.web || s.subs !== p.subs || s.template !== p.template,
);

// ---------- inputs from the other stores ----------

const termRefs = (root: string) =>
  sessionsOf(root)
    .filter((x) => !x.meta?.minimized)
    .map((x) => `term:${x.id}`);
const docRefs = (root: string) => (useFiles.getState().viewer[root]?.items ?? []).map((i) => `doc:${i.key}`);

function toolRefs(root: string): string[] {
  if (root === ORPHAN) return [];
  const wt = findWorktree(root);
  return (wt?.wt.noGit ? ["files"] : TOOLS).map((t) => `tool:${t}`);
}

function fresh(root: string): WtLayout {
  const tpl = get().template;
  const [tools, terms, docs] = [toolRefs(root), termRefs(root), docRefs(root)];
  return { root: tpl ? L.fromTemplate(tpl, tools, terms, docs) : L.defaultLayout(tools, terms, docs), stash: {} };
}

function update(root: string, fn: (w: WtLayout) => WtLayout) {
  const cur = get().wt[root] ?? fresh(root);
  const next = fn(cur);
  if (next !== get().wt[root]) set((s) => ({ wt: { ...s.wt, [root]: next } }));
}

function withRoot(root: string, fn: (n: L.LNode) => L.LNode) {
  update(root, (w) => {
    const r = fn(w.root);
    return r === w.root ? w : { ...w, root: r };
  });
}

/** Adds missing terminals/docs and drops gone ones; needs loaded sessions. */
export function reconcileWorktree(root: string) {
  if (!useStore.getState().sessionsLoaded) return;
  if (root !== ORPHAN && !findWorktree(root)) return;
  update(root, (w) => {
    const r = L.reconcile(w.root, {
      terms: termRefs(root),
      docs: docRefs(root),
      addDocs: !w.docsHidden,
      termGroup: w.termGroup,
      docGroup: w.docGroup,
    });
    // Tabs of browsers and subagents that were closed elsewhere.
    const { web, subs = {} } = get();
    const r2 = L.allTabs(r)
      .filter((t) => (L.isWeb(t) && !web[t.slice(4)]) || (L.isSub(t) && !subs[t]))
      .reduce(L.removeTab, r);
    return r2 === w.root ? w : { ...w, root: r2 };
  });
}

function reconcileSelected() {
  const sel = useStore.getState().selectedWorktree;
  if (sel) reconcileWorktree(sel);
}

/** Shows `tab` in its group and remembers the group for new terminals/docs. */
function showTab(root: string, tab: string) {
  update(root, (w) => {
    const r = L.setActive(w.root, tab);
    const g = L.groupOfTab(r, tab)?.id;
    if (!g) return w;
    const next = { ...w, root: r, focused: g };
    if (L.isTerm(tab)) next.termGroup = g;
    if (L.isDoc(tab)) next.docGroup = g;
    return r === w.root && w.focused === g && next.termGroup === w.termGroup && next.docGroup === w.docGroup ? w : next;
  });
}

useStore.subscribe((s, p) => {
  if (s.sessions !== p.sessions || s.sessionsLoaded !== p.sessionsLoaded || s.worktrees !== p.worktrees)
    reconcileSelected();
  if (s.selectedWorktree !== p.selectedWorktree) reconcileSelected();
  if (s.activeSession !== p.activeSession) {
    for (const [root, id] of Object.entries(s.activeSession)) {
      if (p.activeSession[root] === id) continue;
      reconcileWorktree(root);
      showTab(root, `term:${id}`);
    }
  }
});

useFiles.subscribe((s, p) => {
  if (s.viewer === p.viewer) return;
  for (const [root, v] of Object.entries(s.viewer)) {
    const pv = p.viewer[root];
    if (v === pv) continue;
    const closing = !!pv && v.items.length < pv.items.length;
    // Any other viewer change is an open or activation of `active`.
    const opened = !closing && !!v.active;
    // A preview tab replaced by the next preview keeps its place.
    const replaced = pv && replacedPreview(pv.items, v.items);
    if (replaced) withRoot(root, (n) => L.renameTab(n, `doc:${replaced[0]}`, `doc:${replaced[1]}`));
    if (opened && get().wt[root]?.docsHidden) showDocs(root);
    reconcileWorktree(root);
    if (opened) showTab(root, `doc:${v.active}`);
  }
});

// ---------- actions ----------

export function ensureLayout(root: string) {
  if (!get().wt[root]) update(root, (w) => w);
  reconcileWorktree(root);
}

export function activateTab(root: string, tab: string) {
  if (L.isTerm(tab)) activateSession(Number(tab.slice(5)));
  else if (L.isDoc(tab)) activateItem(root, tab.slice(4));
  showTab(root, tab);
}

export function focusGroup(root: string, groupId: string) {
  if (get().wt[root]?.focused !== groupId) update(root, (w) => ({ ...w, focused: groupId }));
}

export function moveTab(root: string, tab: string, drop: L.Drop) {
  withRoot(root, (n) => L.moveTab(n, tab, drop));
  activateTab(root, tab);
}

/** Removes a tool, browser or subagent tab (terminals and docs close through their own stores). */
export function removeTab(root: string, tab: string) {
  withRoot(root, (n) => L.removeTab(n, tab));
  if (L.isWeb(tab))
    set((s) => {
      const web = { ...s.web };
      delete web[tab.slice(4)];
      return { web };
    });
  if (L.isSub(tab))
    set((s) => {
      const subs = { ...s.subs };
      delete subs[tab];
      return { subs };
    });
}

export function setGroupMode(root: string, groupId: string, mode: "tabs" | "grid") {
  withRoot(root, (n) => L.setMode(n, groupId, mode));
}

export function setSizes(root: string, splitId: string, sizes: number[]) {
  withRoot(root, (n) => L.setSizes(n, splitId, sizes));
}

export function resetLayout(root: string) {
  const webs = L.allTabs(get().wt[root]?.root ?? L.makeGroup([])).filter((t) => L.isWeb(t) || L.isSub(t));
  const w = fresh(root);
  set((s) => ({ wt: { ...s.wt, [root]: w } }));
  if (webs.length) {
    const docs = L.groupsOf(w.root).find((g) => g.tabs.some(L.isDoc));
    withRoot(root, (n) =>
      docs ? webs.reduce((t, x) => L.insertTab(t, docs.id, x, undefined, false), n) : L.placeDocGroup(n, webs),
    );
  }
}

/** Saves this worktree's arrangement as the default for all worktrees. */
export function saveAsDefault(root: string) {
  const w = get().wt[root];
  if (w) set({ template: L.toTemplate(w.root) });
}

export function clearDefault() {
  set({ template: undefined });
}

export const hasDefault = () => !!get().template;

/** Resets every known worktree to the default layout (browser tabs are kept). */
export function applyDefaultToAll() {
  const roots = new Set([...Object.keys(get().wt), ...allWorktreeRoots()]);
  for (const r of roots) resetLayout(r);
}

function allWorktreeRoots(): string[] {
  return Object.values(useStore.getState().worktrees)
    .flat()
    .map((w) => w.path);
}

export function toggleTools(root: string) {
  if (root === ORPHAN) return;
  update(root, (w) => {
    if (L.allTabs(w.root).some(L.isTool)) {
      const { node, stash } = L.hideTabs(w.root, L.isTool);
      return { ...w, root: node, stash: { ...w.stash, tools: stash } };
    }
    const allowed = new Set(toolRefs(root));
    const stash = w.stash.tools?.length
      ? w.stash.tools
      : [...allowed].map((tab, index) => ({ tab, group: "", index, anchors: [] }));
    return {
      ...w,
      root: L.restoreTabs(w.root, stash, L.placeToolGroup, (t) => allowed.has(t)),
      stash: { ...w.stash, tools: undefined },
    };
  });
}

function showDocs(root: string) {
  update(root, (w) => ({
    ...w,
    docsHidden: false,
    root: L.restoreTabs(w.root, w.stash.docs ?? [], L.placeDocGroup),
    stash: { ...w.stash, docs: undefined },
  }));
}

export function toggleDocs(root: string) {
  if (root === ORPHAN) return;
  const w = get().wt[root];
  if (w?.docsHidden) {
    showDocs(root);
    reconcileWorktree(root);
    return;
  }
  update(root, (x) => {
    const { node, stash } = L.hideTabs(x.root, L.isDoc);
    return { ...x, root: node, docsHidden: true, stash: { ...x.stash, docs: stash } };
  });
}

/** Shows a tool tab (adding it if closed) and activates it. */
export function showTool(root: string, tool: Tool) {
  if (!toolRefs(root).includes(`tool:${tool}`)) return;
  const tab = `tool:${tool}`;
  update(root, (w) => {
    if (L.groupOfTab(w.root, tab)) return w;
    const tools = L.groupsOf(w.root).find((g) => g.tabs.some(L.isTool));
    return {
      ...w,
      root: tools ? L.insertTab(w.root, tools.id, tab) : L.placeToolGroup(w.root, [tab]),
      stash: { ...w.stash, tools: undefined },
    };
  });
  showTab(root, tab);
}

/** Opens a browser tab next to the docs (or right of the terminals). */
export function openBrowser(root: string, url: string) {
  const id = L.newId("w");
  const tab = `web:${id}`;
  set((s) => ({ web: { ...s.web, [id]: { url, root } } }));
  update(root, (w) => {
    const target =
      (w.docGroup && L.findGroup(w.root, w.docGroup)) ||
      L.groupsOf(w.root).find((g) => g.tabs.some((t) => L.isDoc(t) || L.isWeb(t)));
    return { ...w, root: target ? L.insertTab(w.root, target.id, tab) : L.placeDocGroup(w.root, [tab]) };
  });
  showTab(root, tab);
  return id;
}

/** Shows the transcript tab of a subagent next to the docs, opening it if needed. */
export function openSubagent(root: string, sessionId: string, agentId: string, title: string) {
  const tab = subTab(sessionId, agentId);
  set((s) => ({ subs: { ...s.subs, [tab]: { title, root } } }));
  update(root, (w) => {
    if (L.groupOfTab(w.root, tab)) return w;
    const target =
      (w.docGroup && L.findGroup(w.root, w.docGroup)) ||
      L.groupsOf(w.root).find((g) => g.tabs.some((t) => L.isDoc(t) || L.isWeb(t) || L.isSub(t)));
    return { ...w, root: target ? L.insertTab(w.root, target.id, tab) : L.placeDocGroup(w.root, [tab]) };
  });
  showTab(root, tab);
}

/** Shows a browser tab of `root` already on `url`'s origin, or opens a new one. */
export function openWebTab(root: string, url: string) {
  const origin = originOf(url);
  const w = get().wt[root];
  const open = Object.entries(get().web).find(
    ([id, x]) => x.root === root && originOf(x.url) === origin && !!w && !!L.groupOfTab(w.root, `web:${id}`),
  );
  if (open) activateTab(root, `web:${open[0]}`);
  else openBrowser(root, url);
}

/** Shows a browser tab of `root` already on exactly `url` (a pull request, say), or opens a new one. */
export function openWebPage(root: string, url: string) {
  const w = get().wt[root];
  const open = Object.entries(get().web).find(
    ([id, x]) => x.root === root && x.url === url && !!w && !!L.groupOfTab(w.root, `web:${id}`),
  );
  if (open) activateTab(root, `web:${open[0]}`);
  else openBrowser(root, url);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function setWebUrl(id: string, url: string) {
  const cur = get().web[id];
  if (cur && cur.url !== url) set((s) => ({ web: { ...s.web, [id]: { ...cur, url } } }));
}

/** ⌘G: grid on/off for the group of the active terminal. */
export function toggleGrid(root: string) {
  const id = useStore.getState().activeSession[root];
  const w = get().wt[root];
  const g = w && (L.groupOfTab(w.root, `term:${id}`) ?? (w.focused ? L.findGroup(w.root, w.focused) : undefined));
  if (g) withRoot(root, (n) => L.setMode(n, g.id, g.mode === "grid" ? "tabs" : "grid"));
}

/** The group to act on: the focused one, else the one of the active terminal. */
export function currentGroup(root: string): L.Group | undefined {
  const w = get().wt[root];
  if (!w) return undefined;
  const id = useStore.getState().activeSession[root];
  return (w.focused && L.findGroup(w.root, w.focused)) || L.groupOfTab(w.root, `term:${id}`) || L.groupsOf(w.root)[0];
}

/** ⌘⇧[ / ⌘⇧]: previous/next tab in the current group. */
export function cycleTab(root: string, delta: number) {
  const g = currentGroup(root);
  const next = g && L.cycle(g, delta);
  if (next) activateTab(root, next);
}

/** Is the terminal on screen (selected worktree, active tab or grid group)? */
export function isTermShown(root: string, id: number): boolean {
  const w = get().wt[root];
  if (!w) return useStore.getState().activeSession[root] === id;
  const g = L.groupOfTab(w.root, `term:${id}`);
  return !!g && (g.mode === "grid" || g.active === `term:${id}`);
}

export function isLocalUrl(uri: string): boolean {
  try {
    const u = new URL(uri);
    return /^https?:$/.test(u.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}
