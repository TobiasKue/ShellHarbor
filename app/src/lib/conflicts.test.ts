import { describe, expect, it } from "vitest";
import { parseConflicts, resolve } from "./conflicts";

const merge = ["a", "<<<<<<< HEAD", "ours", "=======", "theirs", ">>>>>>> feat", "b"].join("\n");
const diff3 = ["<<<<<<< HEAD", "o1", "o2", "||||||| base", "b1", "=======", "t1", ">>>>>>> x"].join("\n");

describe("conflicts", () => {
  it("finds merge and diff3 blocks", () => {
    expect(parseConflicts(merge.split("\n"))).toEqual([{ start: 1, base: null, sep: 3, end: 5 }]);
    expect(parseConflicts(diff3.split("\n"))).toEqual([{ start: 0, base: 3, sep: 5, end: 7 }]);
  });

  it("resolves one block per choice", () => {
    expect(resolve(merge, 0, "ours")).toBe("a\nours\nb");
    expect(resolve(merge, 0, "theirs")).toBe("a\ntheirs\nb");
    expect(resolve(merge, 0, "both")).toBe("a\nours\ntheirs\nb");
    expect(resolve(diff3, 0, "ours")).toBe("o1\no2");
    expect(resolve(diff3, 0, "base")).toBe("b1");
  });

  it("resolves the right block when there are several", () => {
    const two = merge + "\n" + merge;
    expect(resolve(two, 1, "theirs")).toBe(merge + "\na\ntheirs\nb");
  });

  it("ignores unfinished markers", () => {
    expect(parseConflicts(["<<<<<<< x", "a", "======="])).toEqual([]);
  });
});
