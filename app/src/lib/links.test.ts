import { describe, expect, it } from "vitest";
import { findFileLinks, logicalLine } from "../terminals";

describe("file links in terminal output", () => {
  it("finds paths with line and column", () => {
    const l = findFileLinks("error in src/app/main.ts:12:5 here");
    expect(l).toEqual([{ index: 9, length: 20, path: "src/app/main.ts", line: 12, column: 5 }]);
  });

  it("finds relative and absolute paths", () => {
    expect(findFileLinks("./a/b.rs:3").map((l) => l.path)).toEqual(["./a/b.rs"]);
    expect(findFileLinks("/Users/x/p/Cargo.toml").map((l) => l.path)).toEqual(["/Users/x/p/Cargo.toml"]);
  });

  it("leaves URLs and version numbers alone", () => {
    expect(findFileLinks("see https://example.com/x/y.js")).toEqual([]);
    expect(findFileLinks("vite v8.4.2 ready")).toEqual([]);
  });

  it("finds directories and extensionless files by their slash", () => {
    expect(findFileLinks("cd app/src/lib and ./build/ or ~/projects").map((l) => l.path)).toEqual([
      "app/src/lib",
      "./build/",
      "~/projects",
    ]);
    expect(findFileLinks("see src/lib.").map((l) => l.path)).toEqual(["src/lib"]);
    expect(findFileLinks("bare words and 1/2 or 2026/12/09")).toEqual([]);
  });
});

describe("logical lines across soft wraps", () => {
  const row = (s: string, isWrapped: boolean) => ({
    isWrapped,
    length: s.length,
    getCell: (x: number) => ({ getChars: () => s[x].trim(), getWidth: () => 1 }),
  });
  const buf = (rows: ReturnType<typeof row>[]) => ({ length: rows.length, getLine: (y: number) => rows[y] });

  it("joins wrapped rows and maps characters back to cells", () => {
    const b = buf([row("x  ", false), row("at src/ma", false), row("in.ts:4  ", true)]);
    const { text, cells } = logicalLine(b, 2);
    expect(text).toBe("at src/main.ts:4");
    const [l] = findFileLinks(text);
    expect(l.path).toBe("src/main.ts");
    expect(cells[l.index]).toEqual({ x: 3, y: 1 });
    expect(cells[l.index + l.length - 1]).toEqual({ x: 6, y: 2 });
    expect(logicalLine(b, 0).text).toBe("x");
  });
});
