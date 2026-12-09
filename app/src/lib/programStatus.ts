// Program Status Protocol (OSC 7501): programs such as Codex CLI report their state to the
// terminal, e.g. `ESC ] 7501 ; state=blocked:app=codex:kind=permission BEL`.
// Spec: https://www.superlogical.com/rex/docs/build/program-status (revision 0.4).
import type { AgentStatus } from "../api";

export type ProgramState = "idle" | "working" | "done" | "blocked" | "error";

export interface ProgramReport {
  state: ProgramState | "clear";
  /** Record path such as `startup/update`; "" is the root record. */
  id: string;
  app?: string;
  kind?: "permission" | "question" | "auth";
  progress?: number;
  title?: string;
  msg?: string;
}

const STATES = new Set(["idle", "working", "done", "blocked", "error", "clear"]);
const KINDS = new Set(["permission", "question", "auth"]);
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;

function b64(v: string, max: number): string | undefined {
  try {
    const bin = atob(v);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    if (text.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(text)) return undefined;
    return text;
  } catch {
    return undefined;
  }
}

/**
 * Parses the payload after `7501;` of one report. Null for the feature query (`?`), reports
 * without a known state and reports the spec says to discard (bad base64, control characters).
 */
export function parseProgramReport(data: string): ProgramReport | null {
  if (data.length > 4096 || data.trim().startsWith("?")) return null;
  const kv = new Map<string, string>();
  for (const pair of data.split(":")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!/^[a-z]{1,16}$/.test(key) || !VALUE.test(value)) continue;
    kv.set(key, value);
  }
  const state = kv.get("state");
  if (!state || !STATES.has(state)) return null;
  const id = kv.get("id") ?? "";
  if (id && (id.length > 128 || id.split("/").length > 8 || !id.split("/").every((s) => SEGMENT.test(s)))) return null;
  const r: ProgramReport = { state: state as ProgramReport["state"], id };
  const app = kv.get("app");
  if (app && SEGMENT.test(app)) r.app = app;
  const kind = kv.get("kind");
  if (state === "blocked" && kind && KINDS.has(kind)) r.kind = kind as ProgramReport["kind"];
  const progress = Number(kv.get("progress"));
  if ((state === "working" || state === "blocked") && kv.has("progress") && progress >= 0 && progress <= 100)
    r.progress = Math.round(progress);
  for (const [key, max] of [
    ["title", 192],
    ["msg", 2048],
  ] as const) {
    const v = kv.get(key);
    if (v === undefined) continue;
    const text = b64(v, max);
    if (text === undefined) return null;
    r[key] = text;
  }
  return r;
}

interface Rec extends ProgramReport {
  at: number;
}

const MAX_RECORDS = 64;

/**
 * The records one terminal received, and what they mean as an agent status. A `working` →
 * `idle` change of the root record counts as a finished turn (Codex reports `idle` when it waits
 * for the next prompt; the spec's `done` is for programs that exit).
 */
export class ProgramStatus {
  private recs = new Map<string, Rec>();
  /** Root went from working/blocked to idle without a prompt or exit since: a finished turn. */
  private finished = false;
  private turnStarted = 0;
  private changed = 0;
  /** Counts program runs (records appearing in an empty terminal) for a per-run session id. */
  private run = 0;

  constructor(private now: () => number = () => Math.floor(Date.now() / 1000)) {}

  /** Applies the payload of an OSC 7501 sequence; true if the status may have changed. */
  apply(data: string): boolean {
    const r = parseProgramReport(data);
    if (!r) return false;
    const now = this.now();
    if (r.state === "clear") {
      for (const id of [...this.recs.keys()])
        if (!r.id || id === r.id || id.startsWith(`${r.id}/`)) this.recs.delete(id);
      if (!r.id) this.finished = false;
      this.changed = now;
      return true;
    }
    if (r.id === "") {
      const prev = this.recs.get("")?.state;
      if (r.state === "working" && prev !== "working" && prev !== "blocked") this.turnStarted = now;
      if (r.state === "idle")
        this.finished = prev === "working" || prev === "blocked" || (prev === "idle" && this.finished);
      else this.finished = false;
    }
    if (!this.recs.size) this.run++;
    const before = this.recs.get(r.id);
    this.recs.delete(r.id);
    this.recs.set(r.id, { ...r, at: now });
    if (this.recs.size > MAX_RECORDS) this.recs.delete(this.recs.keys().next().value!);
    if (!before || before.state !== r.state || before.kind !== r.kind) this.changed = now;
    return true;
  }

  /**
   * The program exited or the shell shows its prompt again: `working` and `blocked` records are
   * stale (spec: drop them on process exit). Returns true if something was dropped.
   */
  programGone(): boolean {
    let dropped = false;
    for (const [id, rec] of this.recs)
      if (rec.state === "working" || rec.state === "blocked" || rec.state === "idle") {
        this.recs.delete(id);
        dropped = true;
      }
    if (dropped) {
      this.finished = false;
      this.changed = this.now();
    }
    return dropped;
  }

  /** The status to show, null without records. `title` comes from the terminal title. */
  status(termTitle?: string): AgentStatus | null {
    const root = this.recs.get("");
    const all = [...this.recs.values()];
    if (!all.length) return null;
    const app = root?.app ?? all.find((r) => r.app)?.app ?? "program";
    // Any blocked record (e.g. a startup dialog `startup/update`) means the program waits.
    const blocked = all.filter((r) => r.state === "blocked").pop();
    const lead = blocked ?? root ?? all[all.length - 1];
    let state: AgentStatus["state"];
    let detail: string;
    switch (lead.state) {
      case "blocked":
        state = "waiting";
        detail = lead.kind ?? "input";
        break;
      case "working":
        state = "working";
        detail = "working";
        break;
      case "error":
        state = "done";
        detail = "error";
        break;
      case "done":
        state = "done";
        detail = "done";
        break;
      default:
        state = lead === root && this.finished ? "done" : "idle";
        detail = state === "done" ? "done" : "idle";
    }
    return {
      agent: app,
      shellPid: 0,
      sessionId: `${app}:${this.run}`,
      title: lead.title ?? root?.title ?? cleanTitle(termTitle),
      state,
      detail,
      tool: null,
      activity: this.changed,
      turnStarted: this.turnStarted,
      tasksDone: 0,
      tasksTotal: 0,
      agents: 0,
    };
  }
}

/** Terminal title without Codex's leading spinner (braille dots), e.g. "⠋ project" → "project". */
export function cleanTitle(title: string | undefined): string {
  return (title ?? "").replace(/^[⠀-⣿\s]+/, "").trim();
}
