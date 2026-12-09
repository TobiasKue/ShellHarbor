import { describe, expect, it } from "vitest";
import { lineChanges } from "./linediff";

describe("line changes against a base", () => {
  it("marks modified and added lines of the changed text", () => {
    const base = "a\nb\nc\nd";
    expect(lineChanges(base, "a\nB\nc\nd\ne")).toEqual({
      changed: [
        [1, 1],
        [4, 4],
      ],
      removedBefore: [],
    });
  });

  it("marks where base lines were removed", () => {
    expect(lineChanges("a\nb\nc\nd", "a\nd")).toEqual({ changed: [], removedBefore: [1] });
    expect(lineChanges("a\nb", "a")).toEqual({ changed: [], removedBefore: [1] });
  });

  it("handles identical, empty and completely different texts", () => {
    expect(lineChanges("x\ny", "x\ny")).toEqual({ changed: [], removedBefore: [] });
    expect(lineChanges("", "x\ny")).toEqual({ changed: [[0, 1]], removedBefore: [] });
    expect(lineChanges("p\nq", "x\ny\nz")).toEqual({ changed: [[0, 2]], removedBefore: [] });
    expect(lineChanges("a\nb\nc", "c\nb\na")).toEqual({ changed: [[1, 2]], removedBefore: [0] });
    expect(lineChanges("a\nb\nc\nd\ne", "a\nx\nc\ne\nf")).toEqual({
      changed: [
        [1, 1],
        [4, 4],
      ],
      removedBefore: [3],
    });
  });

  it("stays fast on large files with few changes", () => {
    const base = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join("\n");
    const changed = base.replace("line 100\n", "line 100 changed\n").replace("line 15000\n", "");
    const t = performance.now();
    const r = lineChanges(base, changed);
    expect(performance.now() - t).toBeLessThan(500);
    expect(r.changed).toEqual([[100, 100]]);
    expect(r.removedBefore).toEqual([15000]);
  });
});
