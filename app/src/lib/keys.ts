// Platform keyboard rules: the app's shortcuts use ⌘ on macOS and Ctrl+Shift on
// Linux/Windows, because Ctrl alone belongs to the shell there. Where macOS adds ⇧ (⌘⇧P, ⌘⇧F),
// the others add Alt (Ctrl+Shift+Alt+P). Texts are written with ⌘ and converted by `keyLabel`.

function detectMac(): boolean {
  const nav = globalThis.navigator;
  if (!nav) return true;
  return /Mac|iPhone|iPad/.test(nav.platform || nav.userAgent || "");
}

/** True on macOS. Tests pass `mac` explicitly to the functions below. */
export const IS_MAC = detectMac();

/** True on Windows, where terminals also copy and paste with plain Ctrl+C/Ctrl+V. */
export const IS_WINDOWS = /Windows/.test(globalThis.navigator?.userAgent ?? "");

type Keyish = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

/** An app shortcut: `key` as macOS would name it (lower case), `shift` for the ⌘⇧ variants. */
export interface Combo {
  key: string;
  shift: boolean;
}

/** The shortcut this event means, or null if it does not carry the app's modifier. */
export function appCombo(e: Keyish, mac = IS_MAC): Combo | null {
  if (mac) {
    if (!e.metaKey || e.ctrlKey) return null;
    return { key: e.key.toLowerCase(), shift: e.shiftKey };
  }
  if (!e.ctrlKey || !e.shiftKey || e.metaKey) return null;
  // Shift is always held here, so read digits from the physical key and undo the shifted "_".
  const digit = /^Digit([0-9])$/.exec(e.code)?.[1];
  const key = digit ?? (e.key === "_" ? "-" : e.key.toLowerCase());
  return { key, shift: e.altKey };
}

/** Modifier for clicking links in the terminal: ⌘ on macOS, Ctrl elsewhere (clicks never reach the shell). */
export function isLinkClick(e: Pick<MouseEvent, "metaKey" | "ctrlKey">, mac = IS_MAC): boolean {
  return mac ? e.metaKey : e.ctrlKey;
}

/** Terminal copy/paste on Linux/Windows: Ctrl+Shift+C / Ctrl+Shift+V (macOS uses ⌘C/⌘V natively). */
export function clipboardCombo(e: Keyish, mac = IS_MAC): "copy" | "paste" | null {
  if (mac || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return null;
  if (e.code === "KeyC" || e.key.toLowerCase() === "c") return "copy";
  if (e.code === "KeyV" || e.key.toLowerCase() === "v") return "paste";
  return null;
}

/**
 * Plain Ctrl+V / Ctrl+C in a terminal on Windows, as in Windows Terminal: Ctrl+V pastes, Ctrl+C
 * copies only while text is selected and otherwise interrupts the program. Elsewhere both belong
 * to the shell.
 */
export function windowsClipboardCombo(e: Keyish, hasSelection: boolean, windows = IS_WINDOWS): "copy" | "paste" | null {
  // AltGr arrives as Ctrl+Alt: leave it to the keyboard layout.
  if (!windows || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return null;
  const key = e.key.toLowerCase();
  if (key === "v") return "paste";
  if (key === "c" && hasSelection) return "copy";
  return null;
}

/** Turns macOS shortcut labels (⌘T, ⌘⇧F, ⌘-click) into the platform's: Ctrl+Shift+T, Ctrl+Shift+Alt+F, Ctrl-click. */
export function keyLabel(text: string, mac = IS_MAC): string {
  if (mac || !text.includes("⌘")) return text;
  return text.replace(/⌘-/g, "Ctrl-").replace(/⌘⇧/g, "Ctrl+Shift+Alt+").replace(/⌘/g, "Ctrl+Shift+");
}
