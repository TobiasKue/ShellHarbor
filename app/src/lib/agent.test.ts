import { beforeEach, describe, expect, it } from "vitest";
import type { AgentStatus } from "../api";
import { agentDot, agentText, needsUserNow, taskText } from "./agent";
import { setLang } from "../i18n";

beforeEach(() => setLang("de"));

const c = (state: AgentStatus["state"], detail: string, more: Partial<AgentStatus> = {}): AgentStatus => ({
  agent: "claude",
  shellPid: 1,
  sessionId: "s",
  title: "t",
  state,
  detail,
  tool: null,
  activity: 0,
  turnStarted: 0,
  tasksDone: 0,
  tasksTotal: 0,
  agents: 0,
  ...more,
});

describe("agent status", () => {
  it("describes states", () => {
    expect(agentText(c("working", "tool", { tool: "Bash" }))).toBe("arbeitet · Bash");
    expect(agentText(c("waiting", "permission"))).toBe("wartet auf Freigabe");
    expect(agentText(c("done", "limit"))).toBe("Limit erreicht");
    expect(agentText(c("idle", "idle"))).toBe("bereit");
    expect(agentDot(c("waiting", "question"))).toBe("attention");
    expect(agentDot(c("done", "done"))).toBe("done");
    expect(taskText(c("working", "thinking", { tasksDone: 2, tasksTotal: 5 }))).toBe("2/5");
  });

  it("describes states in English", () => {
    setLang("en");
    expect(agentText(c("working", "tool", { tool: "Bash" }))).toBe("working · Bash");
    expect(agentText(c("working", "subagent", { agents: 3 }))).toBe("agents running (3)");
    expect(agentText(c("waiting", "permission"))).toBe("waiting for permission");
    expect(agentText(c("idle", "interrupted"))).toBe("interrupted");
  });

  it("reports only the change into waiting or done", () => {
    expect(needsUserNow(c("working", "tool"), c("waiting", "permission"))).toBe("waiting");
    expect(needsUserNow(c("waiting", "permission"), c("waiting", "permission"))).toBeNull();
    expect(needsUserNow(c("working", "tool"), c("done", "done"))).toBe("done");
    expect(needsUserNow(undefined, c("done", "done"))).toBeNull();
    expect(needsUserNow(c("done", "done"), c("done", "done"))).toBeNull();
  });
});
