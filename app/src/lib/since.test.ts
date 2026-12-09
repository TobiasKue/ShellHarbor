import { describe, expect, it } from "vitest";
import { agentSnapshotDue, parseSince, pickSnapshot, sinceBase } from "./since";

describe("since", () => {
  it("round-trips the compare base and rejects other values", () => {
    const base = sinceBase({ tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", at: 1700000000000 });
    expect(parseSince(base)).toEqual({ tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", at: 1700000000000 });
    expect(parseSince("main")).toBeNull();
    expect(parseSince(null)).toBeNull();
    expect(parseSince("@since:not-a-sha:1")).toBeNull();
    expect(parseSince("@since:abcdef0:x")).toBeNull();
  });

  it("prefers the agent run over the terminal start", () => {
    const snapshot = { tree: "a", at: 1 };
    const agentSnapshot = { tree: "b", at: 2, agent: "s1" };
    expect(pickSnapshot({ snapshot, agentSnapshot })).toEqual({ snap: agentSnapshot, kind: "agent" });
    expect(pickSnapshot({ snapshot })).toEqual({ snap: snapshot, kind: "session" });
    expect(pickSnapshot({})).toBeNull();
    expect(pickSnapshot(undefined)).toBeNull();
  });

  it("takes a new agent snapshot only for a new agent session", () => {
    expect(agentSnapshotDue({}, "s1")).toBe(true);
    expect(agentSnapshotDue({ agentSnapshot: { tree: "b", at: 2, agent: "s1" } }, "s1")).toBe(false);
    expect(agentSnapshotDue({ agentSnapshot: { tree: "b", at: 2, agent: "s1" } }, "s2")).toBe(true);
    expect(agentSnapshotDue({}, undefined)).toBe(false);
  });
});
