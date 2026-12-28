import { describe, expect, it } from "vitest";
import { appCombo, clipboardCombo, isLinkClick, keyLabel, windowsClipboardCombo } from "./keys";

const ev = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean } = {}, code = "") => ({
  key,
  code,
  metaKey: !!mods.meta,
  ctrlKey: !!mods.ctrl,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});

describe("appCombo", () => {
  it("uses ⌘ on macOS and keeps ⇧ as the variant", () => {
    expect(appCombo(ev("t", { meta: true }), true)).toEqual({ key: "t", shift: false });
    expect(appCombo(ev("P", { meta: true, shift: true }), true)).toEqual({ key: "p", shift: true });
    expect(appCombo(ev("t", { meta: true, ctrl: true }), true)).toBeNull();
    expect(appCombo(ev("t", { ctrl: true, shift: true }), true)).toBeNull();
  });

  it("uses Ctrl+Shift elsewhere, leaves Ctrl alone to the shell and maps Alt to the ⇧ variant", () => {
    expect(appCombo(ev("T", { ctrl: true, shift: true }, "KeyT"), false)).toEqual({ key: "t", shift: false });
    expect(appCombo(ev("t", { ctrl: true }, "KeyT"), false)).toBeNull();
    expect(appCombo(ev("t", { meta: true }, "KeyT"), false)).toBeNull();
    expect(appCombo(ev("P", { ctrl: true, shift: true, alt: true }, "KeyP"), false)).toEqual({ key: "p", shift: true });
  });

  it("reads shifted digits and minus as their plain keys", () => {
    expect(appCombo(ev("!", { ctrl: true, shift: true }, "Digit1"), false)?.key).toBe("1");
    expect(appCombo(ev(")", { ctrl: true, shift: true }, "Digit0"), false)?.key).toBe("0");
    expect(appCombo(ev("_", { ctrl: true, shift: true }, "Minus"), false)?.key).toBe("-");
    expect(appCombo(ev("ArrowUp", { ctrl: true, shift: true }, "ArrowUp"), false)?.key).toBe("arrowup");
  });
});

describe("clipboard and links", () => {
  it("copies and pastes with Ctrl+Shift+C/V off macOS only", () => {
    expect(clipboardCombo(ev("C", { ctrl: true, shift: true }, "KeyC"), false)).toBe("copy");
    expect(clipboardCombo(ev("V", { ctrl: true, shift: true }, "KeyV"), false)).toBe("paste");
    expect(clipboardCombo(ev("c", { ctrl: true }, "KeyC"), false)).toBeNull();
    expect(clipboardCombo(ev("C", { ctrl: true, shift: true }, "KeyC"), true)).toBeNull();
  });

  it("pastes with Ctrl+V and copies a selection with Ctrl+C on Windows only", () => {
    const v = ev("v", { ctrl: true }, "KeyV");
    const c = ev("c", { ctrl: true }, "KeyC");
    expect(windowsClipboardCombo(v, false, true)).toBe("paste");
    expect(windowsClipboardCombo(c, true, true)).toBe("copy");
    expect(windowsClipboardCombo(c, false, true)).toBeNull();
    expect(windowsClipboardCombo(ev("v", { ctrl: true, alt: true }, "KeyV"), false, true)).toBeNull();
    expect(windowsClipboardCombo(v, false, false)).toBeNull();
    expect(windowsClipboardCombo(c, true, false)).toBeNull();
  });

  it("opens links with ⌘-click on macOS and Ctrl-click elsewhere", () => {
    expect(isLinkClick({ metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(isLinkClick({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(isLinkClick({ metaKey: false, ctrlKey: true }, false)).toBe(true);
  });
});

describe("keyLabel", () => {
  it("keeps macOS labels and converts them elsewhere", () => {
    expect(keyLabel("New terminal (⌘T)", true)).toBe("New terminal (⌘T)");
    expect(keyLabel("New terminal (⌘T)", false)).toBe("New terminal (Ctrl+Shift+T)");
    expect(keyLabel("⌘⇧P Commands · ⌘P File", false)).toBe("Ctrl+Shift+Alt+P Commands · Ctrl+Shift+P File");
    expect(keyLabel("⌘↑↓ worktree · ⌘↩", false)).toBe("Ctrl+Shift+↑↓ worktree · Ctrl+Shift+↩");
    expect(keyLabel("⌘-click", false)).toBe("Ctrl-click");
  });
});
