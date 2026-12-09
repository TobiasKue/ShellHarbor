import { describe, expect, it } from "vitest";
import { applyOrder, byRank, moveKey, stepKey } from "./order";

const id = (x: string) => x;

describe("applyOrder", () => {
  it("sorts by the saved order", () => {
    expect(applyOrder(["a", "b", "c"], id, ["c", "a", "b"])).toEqual(["c", "a", "b"]);
  });
  it("appends new items in their original order", () => {
    expect(applyOrder(["a", "n1", "b", "n2"], id, ["b", "a"])).toEqual(["b", "a", "n1", "n2"]);
  });
  it("drops removed items from the saved order", () => {
    expect(applyOrder(["a", "c"], id, ["c", "gone", "a"])).toEqual(["c", "a"]);
  });
});

describe("moveKey", () => {
  it("moves before or after a target", () => {
    expect(moveKey(["a", "b", "c"], "c", "a", false)).toEqual(["c", "a", "b"]);
    expect(moveKey(["a", "b", "c"], "a", "c", true)).toEqual(["b", "c", "a"]);
  });
  it("returns the same list when nothing moves", () => {
    const keys = ["a", "b", "c"];
    expect(moveKey(keys, "a", "b", false)).toBe(keys);
    expect(moveKey(keys, "a", "x", false)).toBe(keys);
  });
});

describe("stepKey", () => {
  it("moves one step and stops at the edges", () => {
    expect(stepKey(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(stepKey(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    const keys = ["a", "b"];
    expect(stepKey(keys, "a", -1)).toBe(keys);
  });
});

describe("byRank", () => {
  it("puts unranked items last and ties by the tiebreaker", () => {
    const xs = [
      { r: undefined, t: 1 },
      { r: 1, t: 3 },
      { r: 0, t: 4 },
      { r: undefined, t: 0 },
    ];
    xs.sort((a, b) => byRank(a.r, b.r, a.t - b.t));
    expect(xs.map((x) => x.t)).toEqual([4, 3, 0, 1]);
  });
});
