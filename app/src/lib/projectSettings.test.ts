import { describe, expect, it } from "vitest";
import type { Project } from "../api";
import { applySettings } from "./projectSettings";

const p = (id: string, extra: Partial<Project> = {}): Project => ({
  id,
  name: id,
  path: `/x/${id}`,
  review: { mode: "exclude", templates: [], patterns: [] },
  ...extra,
});

describe("applySettings", () => {
  it("returns null when nothing changed", () => {
    expect(applySettings([p("a"), p("b")], [p("b"), p("a")])).toBeNull();
  });

  it("takes review, commands and warning from disk and keeps order and the rest", () => {
    const current = [p("a", { worktreeOrder: ["/x/a"] }), p("b")];
    const review = { mode: "include" as const, templates: [], patterns: ["src/"] };
    const fresh = [p("b", { commands: [{ name: "t", command: "t" }] }), p("a", { review, settingsWarning: "broken" })];
    const r = applySettings(current, fresh)!;
    expect(r.reviewChanged).toEqual(["a"]);
    expect(r.projects.map((x) => x.id)).toEqual(["a", "b"]);
    expect(r.projects[0]).toEqual({ ...current[0], review, settingsWarning: "broken", commands: undefined });
    expect(r.projects[1].commands).toEqual([{ name: "t", command: "t" }]);
  });

  it("ignores projects that are not loaded here", () => {
    expect(applySettings([p("a")], [p("a"), p("c", { commands: [{ name: "x", command: "x" }] })])).toBeNull();
  });
});
