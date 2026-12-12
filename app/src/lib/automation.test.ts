import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../api";
import {
  agentCommand,
  answerReady,
  autoStarts,
  fromForm,
  hasSlot,
  quotePrompt,
  runMinutes,
  toForm,
  watchAgent,
  type ProjectAutomation,
  type Recipe,
  type Run,
} from "./automation";

const project = (more: Partial<ProjectAutomation> = {}): ProjectAutomation => ({
  project: "/p",
  enabled: true,
  startMode: "automatic",
  maxParallel: 2,
  timeLimitMinutes: 0,
  endAction: "offerPr",
  trusted: true,
  recipeError: null,
  ready: ["A-1", "A-2", "A-3"].map((key) => ({
    site: "s",
    key,
    summary: key,
    url: "",
    status: "To Do",
    labeledBy: null,
    held: null,
  })),
  skipped: [],
  pollError: null,
  polledAt: 0,
  ...more,
});

const run = (key: string, state: Run["state"], p = "/p"): Run => ({
  project: p,
  site: "s",
  key,
  summary: "",
  url: "",
  branch: "",
  base: "main",
  worktree: `/wt/${key}`,
  ticketFile: "",
  questionsFile: "",
  agent: "claude",
  session: 1,
  state,
  startedAt: 1000,
  questionsSeen: null,
  ownComments: [],
  lastComment: 0,
  timeNoted: false,
  ahead: 0,
  warning: null,
});

const status = (state: AgentStatus["state"], detail = "", agent = "claude"): AgentStatus => ({
  agent,
  shellPid: 1,
  sessionId: "x",
  title: "",
  state,
  detail,
  tool: null,
  activity: 0,
  turnStarted: 0,
  tasksDone: 0,
  tasksTotal: 0,
  agents: 0,
});

describe("autoStarts", () => {
  it("fills the free slots of an automatic recipe", () => {
    expect(autoStarts(project(), [], new Set())).toEqual(["A-1", "A-2"]);
    expect(autoStarts(project(), [run("B-1", "running")], new Set())).toEqual(["A-1"]);
    expect(autoStarts(project(), [run("B-1", "done")], new Set(["A-1"]))).toEqual(["A-2"]);
    expect(autoStarts(project(), [run("B-1", "question"), run("B-2", "running")], new Set())).toEqual([]);
    expect(autoStarts(project(), [run("B-1", "running", "/other")], new Set())).toEqual(["A-1", "A-2"]);
  });

  it("starts nothing for an untrusted recipe or a held ticket", () => {
    expect(autoStarts(project({ trusted: false }), [], new Set())).toEqual([]);
    const p = project();
    p.ready[0].held = "dismissed";
    p.ready[1].held = "failed";
    expect(autoStarts(p, [], new Set())).toEqual(["A-3"]);
  });

  it("starts nothing by click mode or when off", () => {
    expect(autoStarts(project({ startMode: "click" }), [], new Set())).toEqual([]);
    expect(autoStarts(project({ enabled: false }), [], new Set())).toEqual([]);
  });

  it("counts the slots for clicks too", () => {
    expect(hasSlot(project(), [run("B-1", "running")])).toBe(true);
    expect(hasSlot(project(), [run("B-1", "running"), run("B-2", "question")])).toBe(false);
    expect(hasSlot(project(), [run("B-1", "done"), run("B-2", "done")])).toBe(true);
  });
});

describe("agentCommand", () => {
  it("quotes the prompt as one POSIX argument and keeps line breaks", () => {
    expect(agentCommand("claude", "Fix it's\nnow", "zsh")).toBe(`claude -- 'Fix it'\\''s\nnow'`);
    expect(agentCommand("codex", "a $(rm) `x`", "bash")).toBe(`codex -- 'a $(rm) \`x\`'`);
  });

  it("ends the options before the prompt and never passes a leading dash", () => {
    expect(agentCommand("claude", "--dangerously-skip-permissions", "zsh")).toBe(
      `claude -- 'dangerously-skip-permissions'`,
    );
    expect(agentCommand("codex", " -x", "bash")).toBe(`codex -- 'x'`);
  });

  it("drops control characters from the ticket text", () => {
    expect(quotePrompt("a\x1b[2Jb\x07\x03\r\nc", "zsh")).toBe(`'a[2Jb\nc'`);
  });

  it("uses literal single quotes in PowerShell, every apostrophe variant doubled", () => {
    expect(quotePrompt("it's $env:X\n\nnext", "pwsh")).toBe(`'it''s $env:X next'`);
    expect(quotePrompt("x’; calc; #", "pwsh.exe")).toBe(`'x’’; calc; #'`);
  });

  it("quotes for fish and cmd.exe, and literally for any shell when unknown", () => {
    expect(quotePrompt("x\\'; calc; #", "fish")).toBe(`'x\\\\\\'; calc; #'`);
    expect(quotePrompt('x" & calc & "%P%', "cmd.exe")).toBe(`"x & calc & P"`);
    expect(quotePrompt("Fix $(calc)", null)).toBe(`"Fix (calc)"`);
  });
});

describe("answerReady", () => {
  it("only when the run's agent runs and waits for input", () => {
    expect(answerReady(status("idle"), true, "claude")).toBe(true);
    expect(answerReady(status("done", "done"), true, "claude")).toBe(true);
    expect(answerReady(status("waiting", "input"), true, "claude")).toBe(true);
  });

  it("not when it ended, works, asks for permission, has no status or is another program", () => {
    expect(answerReady(status("ended"), true, "claude")).toBe(false);
    expect(answerReady(status("working"), true, "claude")).toBe(false);
    expect(answerReady(status("waiting", "permission"), true, "claude")).toBe(false);
    expect(answerReady(status("done", "limit"), true, "claude")).toBe(false);
    expect(answerReady(undefined, true, "claude")).toBe(false);
    expect(answerReady(status("idle"), false, "claude")).toBe(false);
    expect(answerReady(status("idle", "", "codex"), true, "claude")).toBe(false);
  });
});

describe("watchAgent", () => {
  it("finishes only after the agent was seen working and went idle", () => {
    let w = watchAgent(false, status("idle"), true);
    expect(w).toEqual({ seenWorking: false, finish: false });
    w = watchAgent(w.seenWorking, status("working"), true);
    expect(w).toEqual({ seenWorking: true, finish: false });
    w = watchAgent(w.seenWorking, status("waiting"), true);
    expect(w.finish).toBe(false);
    w = watchAgent(w.seenWorking, status("done"), true);
    expect(w).toEqual({ seenWorking: false, finish: true });
  });

  it("treats an exited terminal or a vanished status as idle", () => {
    expect(watchAgent(true, status("working"), false).finish).toBe(true);
    expect(watchAgent(true, undefined, true).finish).toBe(true);
  });
});

describe("recipe form", () => {
  const recipe: Recipe = {
    enabled: true,
    site: "",
    jql: "",
    label: "readyforai",
    labelSetBy: "accounts",
    labelAccounts: ["a1", "a2"],
    startMode: "click",
    agent: "claude",
    prompt: "",
    branch: "feature/{key}-{slug}",
    worktreeCommand: "",
    questionsFile: ".shellharbor/questions-{key}.md",
    answerLabels: { developer: "", requester: "" },
    questionRoute: "jiraComment",
    transitions: { start: "", question: "", review: "" },
    maxParallel: 2,
    timeLimitMinutes: 0,
    endAction: "offerPr",
  };

  it("round-trips and parses lists and numbers", () => {
    expect(fromForm(toForm(recipe))).toEqual(recipe);
    const f = { ...toForm(recipe), labelAccounts: " a1,a2;  a3 ", maxParallel: "x", timeLimitMinutes: "45.7" };
    const r = fromForm(f);
    expect(r.labelAccounts).toEqual(["a1", "a2", "a3"]);
    expect(r.maxParallel).toBe(2);
    expect(r.timeLimitMinutes).toBe(45);
  });

  it("counts minutes since the start", () => {
    expect(runMinutes(run("A-1", "running"), 1000 + 125)).toBe(2);
    expect(runMinutes(run("A-1", "running"), 10)).toBe(0);
  });
});
