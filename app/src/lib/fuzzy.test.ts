import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyScore } from "./fuzzy";

describe("fuzzy", () => {
  it("needs all characters in order", () => {
    expect(fuzzyScore("abc", "a/b/c")).not.toBeNull();
    expect(fuzzyScore("cba", "a/b/c")).toBeNull();
  });

  it("prefers file name matches over directory matches", () => {
    const files = ["store/a.ts", "src/other/zzz.ts", "src/store.ts"];
    expect(fuzzyFilter(files, "store", (f) => f)[0]).toBe("src/store.ts");
  });

  it("prefers contiguous matches", () => {
    expect(fuzzyFilter(["s-t-o-r-e.md", "store.md"], "store", (f) => f)[0]).toBe("store.md");
  });
});
