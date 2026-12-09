import { describe, expect, it } from "vitest";
import { classifyHyperlink } from "./hyperlink";

describe("OSC 8 hyperlink targets", () => {
  it("passes web links through", () => {
    expect(classifyHyperlink("https://example.com/a?b=1")).toEqual({ kind: "url", url: "https://example.com/a?b=1" });
    expect(classifyHyperlink("HTTP://localhost:3000/")).toEqual({ kind: "url", url: "HTTP://localhost:3000/" });
  });

  it("turns file URLs into decoded paths", () => {
    expect(classifyHyperlink("file://Mac.local/Users/t/a%20b.txt")).toEqual({ kind: "file", path: "/Users/t/a b.txt" });
    expect(classifyHyperlink("FILE:///tmp/x")).toEqual({ kind: "file", path: "/tmp/x" });
  });

  it("ignores every other scheme and broken file URLs", () => {
    for (const uri of [
      "javascript:alert(1)",
      "data:text/html,<script>",
      "vscode://file/x",
      "ssh://host",
      "mailto:a@b.c",
      "https://",
      "file://host",
      "file://host/%E0%A4%A",
      "",
    ]) {
      expect(classifyHyperlink(uri)).toBeNull();
    }
  });
});
