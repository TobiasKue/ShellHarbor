// State for the file side of a worktree: tree, git changes and the viewer panel.

import { placeItem } from "./lib/previewTab";
import { create } from "zustand";
import { api, type Change, type Entry, type ReviewScope } from "./api";
import { findWorktree, showError, useStore } from "./store";
import { reviewChanges } from "./lib/review";
import { applySettings } from "./lib/projectSettings";
import { parseSince } from "./lib/since";
import { t } from "./i18n";
import { share } from "./windows";

export interface Side {
  /** `HEAD`, a commit, `:` (index), `:1`/`:2`/`:3` (conflict stages) or `worktree`. */
  rev: string;
  label: string;
}

export type ViewerItem = (
  | { kind: "file"; key: string; path: string; rel: string }
  | { kind: "diff"; key: string; path: string; rel: string; origRel: string | null; left: Side; right: Side }
  | { kind: "merge"; key: string; path: string; rel: string }
) & {
  /**
   * Preview tab (as in VS Code or Rider): the next item opened as a preview takes its place,
   * until it is kept by a double click, an edit or opening it for good.
   */
  preview?: boolean;
};

interface Persisted {
  expanded: Record<string, string[]>; // worktree → expanded dirs
  viewer: Record<string, { items: ViewerItem[]; active: string | null }>;
  compareBase: Record<string, string | null>;
}

interface FilesState extends Persisted {
  dirs: Record<string, Entry[]>;
  fileStatus: Record<string, Record<string, string>>; // worktree → abs path → code
  changes: Record<string, Change[]>;
  mergeBase: Record<string, string | null>;
  dirty: Record<string, boolean>; // viewer item key → unsaved edits
  reviewed: Record<string, Record<string, boolean>>; // worktree → rel → confirmed
  menu: { x: number; y: number; root: string; rel: string } | null; // folder context menu
  /** Request for an editor to jump to a position; `nonce` makes repeats count. */
  reveal: { path: string; line: number; column: number; nonce: number } | null;
}

const KEY = "harbor.files.v1";
/** Expanded folders are per window (a window loads the folders it shows). */
const EXPANDED_KEY = "harbor.files.expanded.v1";

function load(): Persisted {
  const d: Persisted = {
    expanded: {},
    viewer: {},
    compareBase: {},
  };
  try {
    const p = { ...d, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
    const expanded = localStorage.getItem(EXPANDED_KEY);
    return expanded ? { ...p, expanded: JSON.parse(expanded) } : p;
  } catch {
    return d;
  }
}

export const useFiles = create<FilesState>(() => ({
  ...load(),
  dirs: {},
  fileStatus: {},
  changes: {},
  mergeBase: {},
  dirty: {},
  reviewed: {},
  menu: null,
  reveal: null,
}));

const set = useFiles.setState;
const get = useFiles.getState;

// Open viewer items are shared by all windows, like the dock layout that shows them.
share(
  useFiles,
  KEY,
  (s) => ({ viewer: s.viewer, compareBase: s.compareBase }),
  (s, p) => s.viewer !== p.viewer || s.compareBase !== p.compareBase,
);
useFiles.subscribe((s, p) => {
  if (s.expanded !== p.expanded) localStorage.setItem(EXPANDED_KEY, JSON.stringify(s.expanded));
});

export function relOf(root: string, path: string) {
  return path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
}

// ---------- tree ----------

export async function loadDir(dir: string) {
  try {
    const entries = await api.listDir(dir);
    set((s) => ({ dirs: { ...s.dirs, [dir]: entries } }));
  } catch {
    set((s) => {
      const dirs = { ...s.dirs };
      delete dirs[dir];
      return { dirs };
    });
  }
}

export function toggleDir(root: string, dir: string) {
  const list = get().expanded[root] ?? [];
  const open = list.includes(dir);
  set((s) => ({ expanded: { ...s.expanded, [root]: open ? list.filter((d) => d !== dir) : [...list, dir] } }));
  if (!open) void loadDir(dir);
}

/** Reloads root, expanded dirs and git state of a worktree. */
export async function refreshTree(root: string, isGit: boolean) {
  const dirs = [root, ...(get().expanded[root] ?? [])];
  await Promise.all(dirs.map(loadDir));
  if (isGit) {
    await Promise.all([
      api
        .fileStatus(root)
        .then((st) => set((s) => ({ fileStatus: { ...s.fileStatus, [root]: st } })))
        .catch(() => {}),
      refreshChanges(root),
    ]);
  }
}

export async function refreshChanges(root: string) {
  const base = get().compareBase[root] ?? null;
  const since = parseSince(base);
  try {
    const r = since ? await api.changesSince(root, since.tree) : await api.gitChanges(root, base);
    set((s) => ({ changes: { ...s.changes, [root]: r.changes }, mergeBase: { ...s.mergeBase, [root]: r.mergeBase } }));
    await refreshReview(root);
  } catch (e) {
    if (base) {
      showError(t("changes.compareFailed", { base: compareLabel(base), error: String(e) }));
      set((s) => ({ compareBase: { ...s.compareBase, [root]: null } }));
    }
  }
}

// ---------- review ----------

export function scopeOf(root: string): ReviewScope | undefined {
  return findWorktree(root)?.project.review;
}

/** Changed files of the worktree that need a review, one per file. */
export function reviewList(root: string, s = get()): Change[] {
  return reviewChanges(s.changes[root] ?? [], scopeOf(root));
}

export async function refreshReview(root: string) {
  const rels = reviewList(root).map((c) => c.rel);
  if (!rels.length) {
    set((s) => ({ reviewed: { ...s.reviewed, [root]: {} } }));
    return;
  }
  try {
    const st = await api.reviewState(root, rels);
    set((s) => ({ reviewed: { ...s.reviewed, [root]: Object.fromEntries(st.map((x) => [x.rel, x.reviewed])) } }));
  } catch (e) {
    showError(e);
  }
}

export async function setReviewed(root: string, rels: string[], reviewed: boolean) {
  try {
    await api.markReviewed(root, rels, reviewed);
    set((s) => ({
      reviewed: {
        ...s.reviewed,
        [root]: { ...s.reviewed[root], ...Object.fromEntries(rels.map((r) => [r, reviewed])) },
      },
    }));
  } catch (e) {
    showError(e);
  }
}

/** Re-reads the projects' `.shellharbor/project.json` (on window focus) and applies changes. */
export async function reloadProjectSettings() {
  try {
    const r = applySettings(useStore.getState().projects, await api.listProjects());
    if (!r) return;
    useStore.setState({ projects: r.projects });
    for (const id of r.reviewChanged)
      for (const wt of useStore.getState().worktrees[id] ?? []) void refreshReview(wt.path);
  } catch (e) {
    showError(e);
  }
}

/** Saves the project's review scope and re-evaluates all its worktrees. */
export async function setReviewScope(projectId: string, scope: ReviewScope) {
  try {
    const p = await api.setReviewScope(projectId, scope);
    useStore.setState((s) => ({ projects: s.projects.map((x) => (x.id === p.id ? p : x)) }));
    for (const wt of useStore.getState().worktrees[projectId] ?? []) void refreshReview(wt.path);
  } catch (e) {
    showError(e);
  }
}

/** In-scope files about to be committed (staged) that nobody confirmed yet. */
export function unreviewedStaged(root: string): string[] {
  const s = get();
  const staged = new Set((s.changes[root] ?? []).filter((c) => c.area === "staged").map((c) => c.rel));
  return reviewList(root)
    .map((c) => c.rel)
    .filter((rel) => staged.has(rel) && !s.reviewed[root]?.[rel]);
}

/** Readable name of a compare base: the branch, or "session start 14:32". */
export function compareLabel(base: string): string {
  const since = parseSince(base);
  if (!since) return base;
  return t("changes.compareSince", { time: sinceTime(since.at) });
}

/** Time of a snapshot; with the date when it is not from today. */
export function sinceTime(at: number): string {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today ? time : `${d.toLocaleDateString()} ${time}`;
}

export function setCompareBase(root: string, base: string | null) {
  set((s) => ({ compareBase: { ...s.compareBase, [root]: base } }));
  void refreshChanges(root);
}

// ---------- viewer ----------

function viewerOf(root: string) {
  return get().viewer[root] ?? { items: [], active: null };
}

/**
 * Opens `item` and makes it active. As a preview it replaces the current preview tab (unless
 * that one has unsaved changes); opened for good, an existing preview of it is kept.
 */
export function openItem(root: string, item: ViewerItem, preview = false) {
  const v = viewerOf(root);
  const items = placeItem(v.items, item, preview, (key) => !!get().dirty[key]);
  set((s) => ({ viewer: { ...s.viewer, [root]: { items, active: item.key } } }));
}

/** Keeps a preview tab open (double click on the tab, an edit). */
export function pinItem(root: string, key: string) {
  const v = viewerOf(root);
  if (!v.items.some((i) => i.key === key && i.preview)) return;
  const items = v.items.map((i) => (i.key === key ? { ...i, preview: false } : i));
  set((s) => ({ viewer: { ...s.viewer, [root]: { ...v, items } } }));
}

export function openFile(root: string, path: string, line?: number, column = 1, preview = true) {
  openItem(root, { kind: "file", key: `file:${path}`, path, rel: relOf(root, path) }, preview);
  if (line) set({ reveal: { path, line, column, nonce: Date.now() } });
}

/** Opens the fitting view for a change: diff, or the merge view for conflicts. */
export function openChange(root: string, c: Change, mergeBase: string | null, preview = true) {
  const path = `${root}/${c.rel}`;
  if (c.area === "conflict") {
    openItem(root, { kind: "merge", key: `merge:${path}`, path, rel: c.rel }, preview);
    return;
  }
  const sides: Record<string, [Side, Side]> = {
    staged: [
      { rev: "HEAD", label: "HEAD" },
      { rev: ":", label: "Index" },
    ],
    unstaged: [
      { rev: ":", label: "Index" },
      { rev: "worktree", label: t("changes.side.worktree") },
    ],
    untracked: [
      { rev: "", label: t("changes.side.new") },
      { rev: "worktree", label: t("changes.side.worktree") },
    ],
    base: [
      {
        rev: mergeBase ?? "HEAD",
        label: parseSince(get().compareBase[root])
          ? compareLabel(get().compareBase[root] ?? "")
          : t("changes.side.base", { base: get().compareBase[root] ?? "", sha: (mergeBase ?? "").slice(0, 7) }),
      },
      { rev: "worktree", label: t("changes.side.worktree") },
    ],
  };
  const [left, right] = sides[c.area];
  openItem(
    root,
    {
      kind: "diff",
      key: `diff:${c.area}:${left.rev}:${path}`,
      path,
      rel: c.rel,
      origRel: c.orig,
      left,
      right,
    },
    preview,
  );
}

export function activateItem(root: string, key: string) {
  const v = viewerOf(root);
  set((s) => ({ viewer: { ...s.viewer, [root]: { ...v, active: key } } }));
}

export function closeItem(root: string, key: string) {
  const v = viewerOf(root);
  const idx = v.items.findIndex((i) => i.key === key);
  const items = v.items.filter((i) => i.key !== key);
  const active = v.active === key ? (items[Math.max(0, idx - 1)]?.key ?? null) : v.active;
  set((s) => {
    const dirty = { ...s.dirty };
    delete dirty[key];
    return { viewer: { ...s.viewer, [root]: { items, active } }, dirty };
  });
}

export function setDirty(key: string, dirty: boolean) {
  if (!!get().dirty[key] !== dirty) set((s) => ({ dirty: { ...s.dirty, [key]: dirty } }));
  // Editing keeps a preview tab.
  if (dirty) for (const root of Object.keys(get().viewer)) pinItem(root, key);
}

export function statusColor(code: string | undefined): string | undefined {
  switch (code) {
    case "M":
    case "R":
    case "T":
      return "var(--attention)";
    case "A":
    case "?":
      return "var(--ok)";
    case "D":
    case "U":
      return "var(--exited)";
    default:
      return undefined;
  }
}
