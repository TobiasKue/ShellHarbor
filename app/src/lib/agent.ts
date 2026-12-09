// Presentation of coding agent states: Claude Code (SessionPulse status files) and Codex CLI or
// other programs reporting OSC 7501 (lib/programStatus.ts).
import type { AgentStatus } from "../api";
import { t, type MessageKey } from "../i18n";

const WAIT: Record<string, MessageKey> = {
  permission: "agent.wait.permission",
  question: "agent.wait.question",
  plan: "agent.wait.plan",
  input: "agent.wait.input",
  auth: "agent.wait.auth",
};

const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** Product name of the agent, e.g. "Claude" or "Codex"; other OSC 7501 programs by their `app`. */
export function agentName(c: AgentStatus): string {
  return NAMES[c.agent] ?? c.agent;
}

/** Short text for the state, e.g. "working · Bash" or "waiting for permission". */
export function agentText(c: AgentStatus): string {
  switch (c.state) {
    case "working":
      if (c.detail === "compacting") return t("agent.compacting");
      if (c.detail === "subagent") return c.agents ? t("agent.agentsCount", { count: c.agents }) : t("agent.agents");
      return c.tool && c.detail === "tool" ? t("agent.workingTool", { tool: c.tool }) : t("agent.working");
    case "waiting":
      return t(WAIT[c.detail] ?? "agent.waiting");
    case "done":
      if (c.detail === "limit") return t("agent.limit");
      if (c.detail === "error") return t("agent.error");
      return t("agent.done");
    default:
      return t(c.detail === "interrupted" ? "agent.interrupted" : "agent.ready");
  }
}

export type AgentDot = "busy" | "attention" | "done" | "idle";

export function agentDot(c: AgentStatus): AgentDot {
  if (c.state === "working") return "busy";
  if (c.state === "waiting") return "attention";
  if (c.state === "done") return c.detail === "error" || c.detail === "limit" ? "attention" : "done";
  return "idle";
}

/** Did the session just start needing the user (finished or waiting)? */
export function needsUserNow(prev: AgentStatus | undefined, next: AgentStatus): "waiting" | "done" | null {
  if (next.state === "waiting" && (prev?.state !== "waiting" || prev.detail !== next.detail)) return "waiting";
  if (next.state === "done" && prev && prev.state !== "done") return "done";
  return null;
}

export function taskText(c: AgentStatus): string | null {
  return c.tasksTotal > 0 ? `${c.tasksDone}/${c.tasksTotal}` : null;
}
