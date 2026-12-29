import { describe, expect, it } from "vitest";
import { imagePasteKey, isImageOnly } from "./imagePaste";

const clip = (text: string, ...items: [string, string][]) => ({
  getData: () => text,
  items: items.map(([kind, type]) => ({ kind, type })) as unknown as DataTransferItemList,
});

describe("isImageOnly", () => {
  it("takes screenshots and images copied in a browser, but prefers text", () => {
    expect(isImageOnly(clip("", ["file", "image/png"]))).toBe(true);
    expect(isImageOnly(clip("", ["string", "text/html"], ["file", "image/png"]))).toBe(true);
    expect(isImageOnly(clip("a\tb", ["string", "text/plain"], ["file", "image/png"]))).toBe(false);
    expect(isImageOnly(clip("", ["file", "application/pdf"]))).toBe(false);
    expect(isImageOnly(null)).toBe(false);
  });
});

describe("imagePasteKey", () => {
  const key = (foreground: string | null, bracketedPaste = false, agent?: string) =>
    imagePasteKey({ foreground, bracketedPaste, agent });

  it("sends Alt+V to Claude Code, also while a child process is in the foreground", () => {
    expect(key("claude")).toBe("\x1bv");
    expect(key("node")).toBe("\x1bv");
    expect(key("cmd", false, "claude")).toBe("\x1bv");
    expect(key("python", true)).toBe("\x1bv");
    expect(key("wsl", true)).toBe("\x1bv");
  });

  it("sends Ctrl+V to Codex", () => {
    expect(key("codex", true)).toBe("\x16");
    expect(key("cmd", true, "codex")).toBe("\x16");
  });

  it("sends nothing to a plain shell or an editor", () => {
    expect(key("pwsh")).toBeNull();
    expect(key("cmd")).toBeNull();
    expect(key(null)).toBeNull();
    expect(key("nvim", true)).toBeNull();
    expect(key("vi", true)).toBeNull();
  });
});
