// Several app windows ("main", "main-2", …; backend: src-tauri/src/windows.rs).
//
// Each window has its own page: sidebar, selected worktree, terminals (own daemon connection)
// and open editors. Dock layout and open viewer items per worktree are shared: stores call
// `share()`, which writes localStorage and sends the value to the other windows.
//
// A terminal or browser tab is shown by one window only (the first that shows it); the others
// show a hint with "Show here". Browser tabs are native child webviews of the showing window.

import { create, type StoreApi } from "zustand";
import { emit, listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api, errorText } from "./api";
import { shareState } from "./lib/share";
import {
  isMine,
  leaderOf,
  parseRecords,
  windowsToRestore,
  withSelection,
  withoutWindow,
  type WindowRecords,
} from "./lib/windows";

const tauri = "__TAURI_INTERNALS__" in window;
/** Real app (not the browser mock of `npm run dev:web`). */
export const native = tauri && !(window as { __HARBOR_MOCK__?: boolean }).__HARBOR_MOCK__;
export const LABEL: string = tauri ? getCurrentWebviewWindow().label : "main";

export interface WindowsState {
  /** Tab key (`term:<id>`, `web:<id>`) → window that shows it. */
  owners: Record<string, string>;
  windows: string[];
  focused: string | null;
  /** Windows with unsaved edits. */
  dirty: string[];
  /** First answer from the backend arrived; until then this window shows no terminal or browser
   * tab (it must not resize a terminal that another window shows). */
  ready: boolean;
}

export const useWindows = create<WindowsState>(() => ({
  owners: {},
  windows: [LABEL],
  focused: null,
  dirty: [],
  ready: !native,
}));

export const useOwnsTab = (key: string) => useWindows((s) => s.ready && isMine(s.owners, key, LABEL));
export const ownerOf = (key: string): string | undefined => useWindows.getState().owners[key];

/** This window sends notifications and the Dock badge. */
export const isLeader = () => (leaderOf(useWindows.getState().windows) ?? LABEL) === LABEL;
export const otherWindows = () => useWindows.getState().windows.filter((l) => l !== LABEL);
/** Is any window of the app focused? */
export const appFocused = () => document.hasFocus() || useWindows.getState().focused !== null;

/** Listens to an event sent to this window only (daemon output, quit, browser navigation). */
export function listenHere<T>(event: string, cb: EventCallback<T>): Promise<UnlistenFn> {
  return native ? getCurrentWebviewWindow().listen<T>(event, cb) : listen<T>(event, cb);
}

export function newWindow(onError: (msg: string) => void) {
  if (native) api.openWindow(null).catch((e) => onError(errorText(e)));
}

export function takeTab(key: string) {
  if (native) void api.takeTab(key);
}

let lastClaim = "";
/** Tells the backend which terminal and browser tabs this window shows now. */
export function claimTabs(keys: string[]) {
  const json = JSON.stringify([...keys].sort());
  if (!native || json === lastClaim) return;
  lastClaim = json;
  void api.claimTabs(JSON.parse(json));
}

let lastDirty = false;
export function reportDirty(dirty: boolean) {
  if (!native || dirty === lastDirty) return;
  lastDirty = dirty;
  void api.setDirty(dirty);
}

// ---------- shared stores ----------

const receivers = new Map<string, (value: string) => void>();
const SYNC = "harbor-sync";

/** Shares part of a store with the other windows (and persists it). */
export function share<S>(store: StoreApi<S>, key: string, pick: (s: S) => object, changed: (s: S, p: S) => boolean) {
  const send = (k: string, value: string) => {
    if (native) void emit(SYNC, { key: k, value, from: LABEL });
  };
  receivers.set(key, shareState(store, { key, pick, changed, storage: localStorage, send }));
}

// Browser mock: other tabs; app: also covers WebKit sharing localStorage between windows.
window.addEventListener("storage", (e) => {
  if (e.key && e.newValue !== null) receivers.get(e.key)?.(e.newValue);
});
if (native)
  void listen<{ key: string; value: string; from: string }>(SYNC, ({ payload: p }) => {
    if (p.from !== LABEL) receivers.get(p.key)?.(p.value);
  });

// ---------- per-window records (selection, restore) ----------

const RECORDS = "harbor.windows.v1";
const records = (): WindowRecords => parseRecords(localStorage.getItem(RECORDS));

/** Selection this window had last time; undefined if it has no record yet. */
export function savedSelection(): string | null | undefined {
  return records()[LABEL]?.selectedWorktree;
}

export function saveSelection(sel: string | null) {
  localStorage.setItem(RECORDS, JSON.stringify(withSelection(records(), LABEL, sel)));
}

/** The user closed this window: do not bring it back at the next start. */
export function forgetWindow() {
  localStorage.setItem(RECORDS, JSON.stringify(withoutWindow(records(), LABEL)));
}

/** Window state from the backend, and reopening the other windows of the last run. */
export function startWindows(selection: string | null, claim: () => void): () => void {
  saveSelection(selection);
  if (!native) return () => {};
  // Claims first, so tabs that no other window shows are this window's own once ready.
  claim();
  void api
    .windowState()
    .then((s) => useWindows.setState({ ...s, ready: true }))
    .catch(() => useWindows.setState({ ready: true }));
  const un = listen<WindowsState>("windows", (e) => useWindows.setState(e.payload));
  if (LABEL === "main") for (const l of windowsToRestore(records())) void api.openWindow(l).catch(() => {});
  return () => void un.then((f) => f());
}

// Bells cleared in one window are cleared in all (one Dock badge for the app).
export function sendBellCleared(id: number) {
  if (native) void emit("harbor-bell-cleared", { id, from: LABEL });
}

export function onBellCleared(fn: (id: number) => void): Promise<UnlistenFn> {
  if (!native) return Promise.resolve(() => {});
  return listen<{ id: number; from: string }>("harbor-bell-cleared", ({ payload: p }) => {
    if (p.from !== LABEL) fn(p.id);
  });
}
