// Pure helpers for several app windows (see ../windows.ts).

import { groupsOf, isTerm, isWeb, type LNode } from "./layout";

/** What each open window remembers across restarts, by window label. */
export type WindowRecords = Record<string, { selectedWorktree: string | null }>;

/** Terminal and browser tabs a dock shows right now (active tabs, all terminals of a grid). */
export function shownTabs(root: LNode): string[] {
  return groupsOf(root).flatMap((g) => {
    const a = g.active;
    if (!a) return [];
    const terms = g.tabs.filter(isTerm);
    if (g.mode === "grid" && isTerm(a) && terms.length > 1) return terms;
    return isTerm(a) || isWeb(a) ? [a] : [];
  });
}

/** Does this window show the tab? Unclaimed tabs count as its own (single window, browser mock). */
export function isMine(owners: Record<string, string>, key: string, label: string): boolean {
  const o = owners[key];
  return o === undefined || o === label;
}

/** The window that sends notifications and sets the Dock badge: "main", else the lowest number. */
export function leaderOf(labels: string[]): string | undefined {
  const num = (l: string) => (l === "main" ? 1 : Number(l.slice(5)) || Infinity);
  return [...labels].sort((a, b) => num(a) - num(b))[0];
}

export function withSelection(r: WindowRecords, label: string, sel: string | null): WindowRecords {
  return { ...r, [label]: { ...r[label], selectedWorktree: sel } };
}

export function withoutWindow(r: WindowRecords, label: string): WindowRecords {
  const out = { ...r };
  delete out[label];
  return out;
}

/** Windows to reopen at start, besides "main" (which the backend always opens). */
export function windowsToRestore(r: WindowRecords): string[] {
  return Object.keys(r).filter((l) => l !== "main" && /^main-\d+$/.test(l));
}

export function parseRecords(json: string | null): WindowRecords {
  try {
    const v = JSON.parse(json ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
