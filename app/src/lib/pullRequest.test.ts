import { describe, expect, it } from "vitest";
import type { AgentStatus, ReviewComment } from "../api";
import {
  canCreatePr,
  commentsSummary,
  groupComments,
  openComments,
  pasteBytes,
  pickClaudeSession,
  prefillPr,
  titleFromBranch,
} from "./pullRequest";

const comment = (id: number, path: string, line: number, extra: Partial<ReviewComment> = {}): ReviewComment => ({
  id,
  path,
  line,
  oldSide: false,
  body: `comment ${id}`,
  author: "bob",
  created: `2026-12-09T08:${String(id).padStart(2, "0")}:00Z`,
  outdated: false,
  resolved: false,
  url: `https://git.example.com/acme/web/pulls/12/files#issuecomment-${id}`,
  ...extra,
});

const agent = (agentName: string, state: AgentStatus["state"], activity: number): AgentStatus => ({
  agent: agentName,
  shellPid: 1,
  sessionId: "s",
  title: "",
  state,
  detail: "",
  tool: null,
  activity,
  turnStarted: 0,
  tasksDone: 0,
  tasksTotal: 0,
  agents: 0,
});

describe("pull request start values", () => {
  it("offers a new pull request only on a Gitea host and without an open one", () => {
    const info = (state: "open" | "merged" | null) => ({
      host: "https://git.example.com",
      repo: "acme/web",
      branch: "feature/x",
      ci: null,
      pr: state
        ? {
            number: 1,
            title: "",
            state,
            draft: false,
            url: "",
            review: "pending" as const,
            reviews: 0,
            reviewComments: 0,
          }
        : null,
    });
    expect(canCreatePr(undefined)).toBe(false);
    expect(canCreatePr(null)).toBe(false);
    expect(canCreatePr(info(null))).toBe(true);
    expect(canCreatePr(info("merged"))).toBe(true);
    expect(canCreatePr(info("open"))).toBe(false);
  });

  it("makes a title from the branch name", () => {
    expect(titleFromBranch("feature/checkout-form")).toBe("Checkout form");
    expect(titleFromBranch("fix_login_redirect")).toBe("Fix login redirect");
    expect(titleFromBranch("abc-12-fix-login")).toBe("ABC-12: Fix login");
    expect(titleFromBranch("feature/ABC-7")).toBe("ABC-7");
    expect(titleFromBranch("-")).toBe("-");
  });

  it("uses a single commit as title and lists several in the description", () => {
    expect(prefillPr("feature/x", ["Add the form"])).toEqual({ title: "Add the form", body: "" });
    expect(prefillPr("feature/checkout-form", ["First step", " ", "Second step"])).toEqual({
      title: "Checkout form",
      body: "- First step\n- Second step",
    });
    expect(prefillPr("feature/checkout-form", [])).toEqual({ title: "Checkout form", body: "" });
  });
});

describe("review comments", () => {
  it("groups by file and line, keeping the old side apart", () => {
    const list = [
      comment(1, "README.md", 5, { oldSide: true }),
      comment(2, "src/a.ts", 3),
      comment(3, "src/a.ts", 3),
      comment(4, "src/a.ts", 3, { oldSide: true }),
      comment(5, "src/b.ts", 1),
    ];
    const g = groupComments(list);
    expect(g.map((f) => f.path)).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
    expect(g[1].lines.map((l) => [l.line, l.oldSide, l.comments.map((c) => c.id)])).toEqual([
      [3, false, [2, 3]],
      [3, true, [4]],
    ]);
  });

  it("summarises open comments in one line each", () => {
    const list = [
      comment(1, "src/a.ts", 3, { body: "Use the shared\n\nvalidator here." }),
      comment(2, "src/a.ts", 9, { outdated: true }),
      comment(3, "README.md", 5, { oldSide: true, author: "dave", body: "Keep this." }),
      comment(4, "src/b.ts", 1, { resolved: true }),
    ];
    const open = openComments(list);
    expect(open.map((c) => c.id)).toEqual([1, 3]);
    expect(commentsSummary(12, open)).toBe(
      "Review comments on pull request #12:\n" +
        "- src/a.ts:3 (bob): Use the shared validator here.\n" +
        "- README.md:5 (old side) (dave): Keep this.",
    );
    const long = commentsSummary(1, [comment(1, "a", 1, { body: "x".repeat(1000) })]);
    expect(long.length).toBeLessThan(460);
    expect(long.endsWith("…")).toBe(true);
  });

  it("types without pressing Enter", () => {
    expect(pasteBytes("a\nb", true)).toBe("\x1b[200~a\rb\x1b[201~");
    expect(pasteBytes("a\x1b[201~\nb", true)).toBe("\x1b[200~a[201~\rb\x1b[201~");
    expect(pasteBytes("Review:\n- a\n\n- b\n", false)).toBe("Review: - a - b");
    expect(pasteBytes("x\r\ny", true)).not.toMatch(/[\r\n]$/);
    // Foreign text (review comments, Jira answers) must not end the paste or send keys.
    expect(pasteBytes("a\x1b[20\x1b[201~1~; rm -rf ~\n", true)).toBe("\x1b[200~a[20[201~1~; rm -rf ~\r\x1b[201~");
    expect(pasteBytes("a\x03b\x1b[Ac\x9bd\x7f", true)).toBe("\x1b[200~ab[Acd\x1b[201~");
    expect(pasteBytes("a\x03b\x1bc", false)).toBe("abc");
  });

  it("picks the active Claude terminal, else the most recently active one", () => {
    const agents = {
      1: agent("claude", "idle", 100),
      2: agent("codex", "working", 500),
      3: agent("claude", "working", 300),
      4: agent("claude", "ended", 900),
    };
    expect(pickClaudeSession([1, 2, 3, 4], agents, 1)).toBe(1);
    expect(pickClaudeSession([1, 2, 3, 4], agents, 2)).toBe(3);
    expect(pickClaudeSession([1, 2, 3, 4], agents, undefined)).toBe(3);
    expect(pickClaudeSession([2, 4, 5], agents, 2)).toBe(null);
  });
});
