// Agent status and attention per terminal: Claude Code statuses (SessionPulse files),
// statuses programs report in the terminal (OSC 7501, e.g. Codex CLI), output bursts, and
// the alert when an unseen terminal needs the user.

import { api, type AgentStatus } from "./api";
import { offerChanges, onAgentStatuses } from "./sessionChanges";
import { notifyAttention } from "./notify";
import { needsUserNow } from "./lib/agent";
import { sessionsOf, useStore, runsProgram } from "./store";
import { peekTerm } from "./terminals";
import { LABEL, ownerOf, useWindows } from "./windows";
import { isTermShown } from "./layout";

const lastOutput = new Map<number, number>();
const BUSY_MS = 1500;
const LONG_BURST_MS = 5000;
const burstStart = new Map<number, number>();

/** Is the session currently on screen (in this or another focused window)? */
function isVisible(id: number): boolean {
  const owner = ownerOf(`term:${id}`);
  if (owner && owner !== LABEL) return useWindows.getState().focused === owner;
  const s = useStore.getState();
  const x = s.sessions[id];
  if (!x || !document.hasFocus()) return false;
  const sel = s.selectedWorktree;
  if (!sel || !sessionsOf(sel).some((y) => y.id === id)) return false;
  return isTermShown(sel, id);
}

/** Claude Code statuses by session id, from the last poll of SessionPulse's files. */
let claudeById: Record<number, AgentStatus> = {};
/** OSC 7501 reports during the scrollback replay are history: no status or alert from them yet. */
const REPLAY_MS = 2500;
/** A shell in the foreground drops working/blocked records only if they are older (foreground is polled). */
const GONE_AFTER_S = 5;

async function refreshClaude() {
  const s = useStore.getState();
  const byPid = new Map<number, number>();
  for (const x of Object.values(s.sessions)) if (x.alive && x.pid) byPid.set(x.pid, x.id);
  const list = byPid.size ? await api.claudeStatuses([...byPid.keys()]) : [];
  claudeById = {};
  for (const c of list) {
    const id = byPid.get(c.shellPid);
    if (id !== undefined) claudeById[id] = c;
  }
  applyAgents();
}

/** Combines Claude Code statuses with those programs report in the terminal (Codex CLI). */
function applyAgents() {
  const s = useStore.getState();
  const next: Record<number, AgentStatus> = {};
  const now = Date.now();
  for (const x of Object.values(s.sessions)) {
    if (!x.alive) continue;
    if (claudeById[x.id]) {
      next[x.id] = claudeById[x.id];
      continue;
    }
    const h = peekTerm(x.id);
    if (!h || now - h.createdAt < REPLAY_MS) continue;
    let st = h.program.status(s.termTitle[x.id]);
    // Program gone without `state=clear` (crash, kill): the shell is back in the foreground.
    if (st && !runsProgram(x) && now / 1000 - st.activity > GONE_AFTER_S && h.program.programGone())
      st = h.program.status(s.termTitle[x.id]);
    // Unique per terminal and run: session changes snapshot each new id (sessionChanges.ts).
    if (st) next[x.id] = { ...st, sessionId: `${st.sessionId}@${x.id}` };
  }
  for (const [k, v] of Object.entries(next)) {
    const why = needsUserNow(s.agents[Number(k)], v);
    if (why) flagAttention(Number(k), why);
    if (why === "done") void offerChanges(Number(k));
  }
  onAgentStatuses(next);
  const prev = s.agents;
  const same =
    Object.keys(prev).length === Object.keys(next).length &&
    Object.entries(next).every(([k, v]) => JSON.stringify(prev[Number(k)]) === JSON.stringify(v));
  if (!same) useStore.setState({ agents: next });
}

let agentTimer = 0;
export function scheduleAgents() {
  window.clearTimeout(agentTimer);
  agentTimer = window.setTimeout(applyAgents, 150);
}

export function flagAttention(id: number, reason: "bell" | "done" | "exit" | "waiting" = "bell") {
  if (isVisible(id)) return;
  useStore.setState((s) => ({ bell: { ...s.bell, [id]: true } }));
  void notifyAttention(id, reason);
}

/** Terminal `id` printed something (busy tracking). */
export function noteOutput(id: number) {
  lastOutput.set(id, Date.now());
}

/** Polls Claude Code statuses and tracks output bursts; returns the stop function. */
export function startAgentPolling(): () => void {
  const claudeTimer = window.setInterval(() => void refreshClaude().catch(() => {}), 1500);
  const busyTimer = window.setInterval(() => {
    const now = Date.now();
    const prev = useStore.getState().busy;
    const busy: Record<number, boolean> = {};
    let changed = false;
    for (const id of Object.keys(useStore.getState().sessions).map(Number)) {
      busy[id] = now - (lastOutput.get(id) ?? 0) < BUSY_MS;
      if (busy[id] !== !!prev[id]) {
        changed = true;
        if (busy[id]) burstStart.set(id, now);
        // A long burst that ended while unseen (e.g. an agent finished); short
        // bursts like log lines of a dev server do not count.
        // Sessions with an agent status (Claude Code, Codex) report "done" from there.
        else if (now - (burstStart.get(id) ?? now) >= LONG_BURST_MS && !useStore.getState().agents[id])
          flagAttention(id, "done");
      }
    }
    if (changed) useStore.setState({ busy });
  }, 500);
  return () => {
    window.clearInterval(claudeTimer);
    window.clearInterval(busyTimer);
  };
}
