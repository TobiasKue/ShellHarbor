// Dev servers seen in terminal output, per session. Only URLs whose port answers a TCP
// connect are shown; an entry goes when the server stops, its session exits, or it
// never answered (e.g. an old URL in the scrollback replay).

import { create } from "zustand";
import { api } from "./api";
import type { DevUrl } from "./lib/devserver";
import { groupOf, runsProgram, selectWorktree, useStore } from "./store";
import { openWebTab } from "./layout";

export interface DevServer {
  url: string;
  port: number;
  /** Last time the URL was printed. */
  seen: number;
  alive: boolean;
  wasAlive: boolean;
}

export const useDevServers = create<{ bySession: Record<number, DevServer[]> }>(() => ({ bySession: {} }));

const set = useDevServers.setState;
const get = useDevServers.getState;

/** A URL whose port never answered within this time is dropped. */
const GRACE_MS = 30_000;
const CHECK_MS = 4000;

/** May session `id` take `port` from session `other`? Not from one still running a program, unless it runs one too. */
function mayTake(id: number, other: number): boolean {
  const s = useStore.getState().sessions;
  const mine = s[id];
  const theirs = s[other];
  return !theirs || !runsProgram(theirs) || (!!mine && runsProgram(mine));
}

export function addDevUrls(id: number, urls: DevUrl[]) {
  if (!urls.length) return;
  const now = Date.now();
  set((st) => {
    const bySession = { ...st.bySession };
    const take: DevUrl[] = [];
    for (const u of urls) {
      const owner = Object.entries(bySession).find(
        ([sid, list]) => Number(sid) !== id && list.some((x) => x.port === u.port),
      );
      if (owner && !mayTake(id, Number(owner[0]))) continue;
      // A port printed here no longer belongs to the other terminal (its server is gone).
      if (owner) bySession[Number(owner[0])] = owner[1].filter((x) => x.port !== u.port);
      take.push(u);
    }
    const list = [...(bySession[id] ?? [])];
    for (const u of take) {
      const i = list.findIndex((x) => x.port === u.port);
      if (i >= 0) list[i] = { ...list[i], url: u.url, seen: now };
      else list.push({ ...u, seen: now, alive: false, wasAlive: false });
    }
    bySession[id] = list;
    return { bySession: prune(bySession) };
  });
  scheduleCheck(300);
}

function prune(bySession: Record<number, DevServer[]>) {
  for (const k of Object.keys(bySession).map(Number)) if (!bySession[k].length) delete bySession[k];
  return bySession;
}

let timer = 0;
function scheduleCheck(ms: number) {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void check(), ms);
}

let running = false;
async function check() {
  const ports = [...new Set(Object.values(get().bySession).flatMap((l) => l.map((x) => x.port)))];
  if (!ports.length || running) return;
  running = true;
  let alive: Map<number, boolean>;
  try {
    const res = await api.portsAlive(ports);
    alive = new Map(ports.map((p, i) => [p, !!res[i]]));
  } catch {
    return;
  } finally {
    running = false;
  }
  const now = Date.now();
  const prev = get().bySession;
  const bySession: Record<number, DevServer[]> = {};
  let changed = false;
  for (const [sid, list] of Object.entries(prev)) {
    const next = list.flatMap((x): DevServer[] => {
      const a = alive.get(x.port);
      if (a === undefined) return [x]; // added during the check
      if (a) return x.alive ? [x] : [{ ...x, alive: true, wasAlive: true }];
      // Stopped, or never answered: gone. Otherwise still waiting for the server.
      if (x.wasAlive || now - x.seen > GRACE_MS) return [];
      return x.alive ? [{ ...x, alive: false }] : [x];
    });
    if (next.length !== list.length || next.some((x, i) => x !== list[i])) changed = true;
    if (next.length) bySession[Number(sid)] = next;
  }
  if (changed) set({ bySession });
}

/** Periodic liveness check; drops the entries of sessions that exited or were closed. */
export function startDevServerChecks(): () => void {
  const interval = window.setInterval(() => void check(), CHECK_MS);
  const unsub = useStore.subscribe((s, p) => {
    if (s.sessions === p.sessions) return;
    const cur = get().bySession;
    const gone = Object.keys(cur)
      .map(Number)
      .filter((id) => !s.sessions[id]?.alive);
    if (!gone.length) return;
    const bySession = { ...cur };
    for (const id of gone) delete bySession[id];
    set({ bySession });
  });
  return () => {
    window.clearInterval(interval);
    window.clearTimeout(timer);
    unsub();
  };
}

/** Running dev servers of one session (alive only). */
export function liveServers(id: number, st = get()): DevServer[] {
  return (st.bySession[id] ?? []).filter((x) => x.alive);
}

/** Opens the server in a browser tab of the session's worktree (an open tab on it is reused). */
export function openDevServer(id: number, url: string) {
  const x = useStore.getState().sessions[id];
  if (!x) return;
  const root = groupOf(x);
  if (root !== useStore.getState().selectedWorktree) selectWorktree(root);
  openWebTab(root, url);
}
