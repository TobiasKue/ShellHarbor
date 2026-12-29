// Pasting an image into a terminal on Windows. Terminals carry text only: programs such as
// Claude Code read the image from the clipboard themselves when their paste key arrives. There
// Ctrl+V never reaches them (it pastes text), so it is turned into the key they wait for.

const ALT_V = "\x1bv";
const CTRL_V = "\x16";

/** Does the clipboard hold an image and no text? Text wins, e.g. cells copied from Excel bring both. */
export function isImageOnly(data: Pick<DataTransfer, "getData" | "items"> | null): boolean {
  if (!data || data.getData("text/plain")) return false;
  return Array.from(data.items).some((i) => i.kind === "file" && i.type.startsWith("image/"));
}

/**
 * The image paste key of the program in a terminal, or null if none is known to take images.
 *
 * `foreground` is the newest descendant of the shell, so it may name a child of Claude Code (an
 * MCP server, a command) or `wsl`. A program that asked for bracketed paste then counts as
 * Claude Code; plain PowerShell and cmd.exe do not ask for it and get nothing.
 */
export function imagePasteKey(p: {
  /** Agent that reports its status in this terminal (`claude`, `codex`). */
  agent?: string;
  foreground: string | null;
  bracketedPaste: boolean;
}): string | null {
  const fg = p.foreground?.toLowerCase() ?? "";
  if (p.agent === "claude") return ALT_V;
  if (p.agent === "codex" || fg === "codex") return CTRL_V;
  // Esc would end the insert mode of an editor.
  if (/^(n?vim?|gvim|nano|hx)$/.test(fg)) return null;
  if (/^(claude|node|bun)$/.test(fg) || p.bracketedPaste) return ALT_V;
  return null;
}
