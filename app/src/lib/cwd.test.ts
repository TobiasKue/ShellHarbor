import { describe, expect, it } from "vitest";
import { fileLinkCandidates, parseOsc7 } from "./cwd";

describe("OSC 7 current directory", () => {
  it("reads the path and decodes percent escapes", () => {
    expect(parseOsc7("file://Mac.local/Users/t/my%20dir%20%C3%A4")).toBe("/Users/t/my dir ä");
  });

  it("accepts an empty host and keeps the root", () => {
    expect(parseOsc7("file:///")).toBe("/");
    expect(parseOsc7("file:///tmp/x/")).toBe("/tmp/x");
  });

  it("rejects other schemes and broken escapes", () => {
    expect(parseOsc7("http://host/x")).toBeNull();
    expect(parseOsc7("file://host/%E0%A4%A")).toBeNull();
  });
});

describe("file link candidates", () => {
  it("tries the shell's directory before worktree and start directory", () => {
    const dirs = { shell: "/w/sub", worktree: "/w", start: "/w" };
    expect(fileLinkCandidates("./a.ts", dirs)).toEqual(["/w/sub/a.ts", "/w/a.ts"]);
  });

  it("falls back to worktree and start directory without OSC 7", () => {
    expect(fileLinkCandidates("a.ts", { worktree: "/w", start: "/s" })).toEqual(["/w/a.ts", "/s/a.ts"]);
  });

  it("keeps absolute paths", () => {
    expect(fileLinkCandidates("/x/a.ts", { shell: "/w", start: "/w" })).toEqual(["/x/a.ts"]);
  });
});
