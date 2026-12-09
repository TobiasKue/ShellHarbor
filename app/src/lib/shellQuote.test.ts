import { describe, expect, it } from "vitest";
import { pathsFromUriList, shellQuote } from "./shellQuote";

describe("dropped paths for the shell", () => {
  it("leaves plain paths alone and escapes the rest", () => {
    expect(shellQuote("/Users/a/shot.png")).toBe("/Users/a/shot.png");
    expect(shellQuote("/Users/a/My Shot (1).png")).toBe("/Users/a/My\\ Shot\\ \\(1\\).png");
    expect(shellQuote("/tmp/it's&$x")).toBe("/tmp/it\\'s\\&\\$x");
  });

  it("quotes for PowerShell on Windows", () => {
    expect(shellQuote("C:\\Users\\a\\My Shot.png", true)).toBe('"C:\\Users\\a\\My Shot.png"');
  });

  it("reads file URLs from a uri list", () => {
    expect(pathsFromUriList("# comment\r\nfile:///home/a/My%20File.txt\r\nhttps://x.org/\r\n")).toEqual([
      "/home/a/My File.txt",
    ]);
  });
});
