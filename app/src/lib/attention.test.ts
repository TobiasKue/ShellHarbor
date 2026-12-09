import { describe, expect, it } from "vitest";
import { attentionOrder, mergeCandidates, nextAttention, type AttentionCandidate } from "./attention";

describe("attentionOrder", () => {
  it("puts waiting before done and skips other states", () => {
    const list: AttentionCandidate[] = [
      { sessionId: 1, state: "done" },
      { sessionId: 2, state: "working" },
      { sessionId: 3, state: "waiting" },
      { sessionId: 4, state: null },
      { sessionId: 5, state: "waiting" },
    ];
    expect(attentionOrder(list)).toEqual([3, 5, 1]);
  });

  it("sorts oldest first, then sessions without timestamp in input order", () => {
    const list: AttentionCandidate[] = [
      { sessionId: 1, state: "waiting" },
      { sessionId: 2, state: "waiting", since: 300 },
      { sessionId: 3, state: "waiting", since: 100 },
      { sessionId: 4, state: "waiting" },
      { sessionId: 5, state: "done", since: 50 },
    ];
    expect(attentionOrder(list)).toEqual([3, 2, 1, 4, 5]);
  });
});

describe("nextAttention", () => {
  const list: AttentionCandidate[] = [
    { sessionId: 10, state: "waiting" },
    { sessionId: 20, state: "done" },
    { sessionId: 30, state: "waiting" },
  ];

  it("starts with the first when the current session is not a candidate", () => {
    expect(nextAttention(list, null)).toBe(10);
    expect(nextAttention(list, 99)).toBe(10);
  });

  it("cycles through the order and wraps around", () => {
    expect(nextAttention(list, 10)).toBe(30);
    expect(nextAttention(list, 30)).toBe(20);
    expect(nextAttention(list, 20)).toBe(10);
  });

  it("returns null when nothing (else) needs the user", () => {
    expect(nextAttention([], null)).toBeNull();
    expect(nextAttention([{ sessionId: 1, state: "idle" }], null)).toBeNull();
    expect(nextAttention([{ sessionId: 1, state: "waiting" }], 1)).toBeNull();
  });

  it("accepts any session key, e.g. provider ids", () => {
    expect(nextAttention([{ sessionId: "codex:a", state: "done" }], "x")).toBe("codex:a");
  });
});

describe("mergeCandidates", () => {
  it("keeps the most urgent state per session, then the older one", () => {
    const claude: AttentionCandidate[] = [
      { sessionId: 1, state: "done" },
      { sessionId: 2, state: "waiting", since: 200 },
    ];
    const other: AttentionCandidate[] = [
      { sessionId: 1, state: "waiting", since: 5 },
      { sessionId: 2, state: "waiting", since: 100 },
      { sessionId: 3, state: "working" },
    ];
    expect(mergeCandidates(claude, other)).toEqual([
      { sessionId: 1, state: "waiting", since: 5 },
      { sessionId: 2, state: "waiting", since: 100 },
    ]);
  });
});
