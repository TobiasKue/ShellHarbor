// Width of the project sidebar: dragged at its right edge, kept across restarts.

export const SIDEBAR_DEFAULT = 280;
export const SIDEBAR_MIN = 180;
export const SIDEBAR_MAX = 640;
const KEY = "harbor.sidebar.width.v1";

/** Keeps the sidebar between its limits and leaves at least half the window for the rest. */
export function clampSidebarWidth(px: number, windowWidth: number): number {
  const max = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.floor(windowWidth / 2)));
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN, px)));
}

export function loadSidebarWidth(storage: Pick<Storage, "getItem"> = localStorage): number {
  const v = Number(storage.getItem(KEY));
  return Number.isFinite(v) && v > 0 ? v : SIDEBAR_DEFAULT;
}

export function saveSidebarWidth(px: number, storage: Pick<Storage, "setItem"> = localStorage) {
  storage.setItem(KEY, String(px));
}
