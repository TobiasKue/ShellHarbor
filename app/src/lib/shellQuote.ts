// Quoting of text typed into a terminal: dropped file paths (like Terminal.app on macOS) and
// prompts with ticket text. The text comes from outside (file names, Jira), so it must stay one
// literal argument in whatever shell reads it.
//
// The shell is taken from the session's foreground process (the daemon reports it, see
// `harbor-daemon/src/shell.rs` for the program a terminal starts, `HARBOR_SHELL` included):
// - POSIX (sh, bash, zsh, …): '…', an apostrophe as '\''.
// - fish: '…' where only \ and ' are special: \\ and \'.
// - PowerShell: '…'. PowerShell ends a single-quoted string at any of ' ‘ ’ ‚ ‛, a doubled one
//   stands for itself: every variant is doubled.
// - cmd.exe: "…" keeps & | < > ^ ( ) literal, but %VAR% (and !VAR! with delayed expansion) are
//   expanded even there and " cannot be escaped: text drops " % !, paths holding % or ! are
//   refused.
// - Unknown (no foreground yet, another program such as WSL): a form that is literal in all of
//   them: "…" without $ ` \ % ! and the double-quote variants PowerShell knows (“ ” „).
// Control characters are never typed: Ctrl-C, ESC or CR in the text would act as keys (abort the
// line, run its first half) even inside quotes.

export type ShellKind = "posix" | "fish" | "pwsh" | "cmd" | "unknown";

/** Shell of a process name as the daemon reports it (`zsh`, `-zsh`, `pwsh.exe`, `/bin/fish`). */
export function shellKind(program: string | null | undefined): ShellKind {
  const name = (program ?? "")
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/^-/, "")
    .replace(/\.exe$/, "");
  if (["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash"].includes(name)) return "posix";
  if (name === "fish") return "fish";
  if (name === "pwsh" || name === "powershell") return "pwsh";
  if (name === "cmd") return "cmd";
  return "unknown";
}

// C0 (with tab, CR, LF and ESC), DEL and C1.
const CONTROLS = /[\x00-\x1f\x7f-\x9f]/g;
const PWSH_QUOTES = /['‘’‚‛]/g;

/**
 * Text (a prompt with ticket text) as one shell argument. Control characters are dropped; line
 * breaks stay only for POSIX shells and only with `keepLines`, otherwise they become spaces.
 */
export function quoteText(text: string, shell: string | null | undefined, keepLines = false): string {
  const kind = shellKind(shell);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const clean = lines.map((l) => l.replace(CONTROLS, ""));
  const one = clean.join(" ").replace(/ {2,}/g, " ");
  switch (kind) {
    case "posix":
      return `'${(keepLines ? clean.join("\n") : one).replace(/'/g, `'\\''`)}'`;
    case "fish":
      return `'${one.replace(/[\\']/g, (c) => `\\${c}`)}'`;
    case "pwsh":
      return `'${one.replace(PWSH_QUOTES, (c) => c + c)}'`;
    case "cmd":
      return `"${one.replace(/["%!]/g, "").replace(/(\\+)$/, "$1$1")}"`;
    default:
      return `"${one.replace(/["“”„]/g, "'").replace(/[$`\\%!]/g, "")}"`;
  }
}

const SAFE = /^[A-Za-z0-9_\-./~+@%:,=]+$/;

/**
 * A dropped file path for the terminal, or null if it cannot be typed safely (control characters
 * in the name; % or ! for cmd.exe). An unknown foreground (e.g. Claude Code reading the drop)
 * gets the platform's default shell form: backslashes on macOS/Linux, PowerShell on Windows.
 */
export function quotePath(path: string, shell: string | null | undefined, windows: boolean): string | null {
  if (/[\x00-\x1f\x7f-\x9f]/.test(path)) return null;
  let kind = shellKind(shell);
  if (kind === "unknown") kind = windows ? "pwsh" : "posix";
  if (kind === "cmd") return /[%!"]/.test(path) ? null : `"${path}"`;
  if (kind === "pwsh") return SAFE.test(path) ? path : `'${path.replace(PWSH_QUOTES, (c) => c + c)}'`;
  if (kind === "fish") return SAFE.test(path) ? path : `'${path.replace(/[\\']/g, (c) => `\\${c}`)}'`;
  if (SAFE.test(path)) return path;
  return path.replace(/[^A-Za-z0-9_\-./~+@%:,=]/g, (c) => `\\${c}`);
}

/** Paths from a `text/uri-list` drag (Linux), `file://` entries only. */
export function pathsFromUriList(list: string): string[] {
  return list
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("file://"))
    .map((l) => {
      try {
        return decodeURIComponent(new URL(l).pathname);
      } catch {
        return "";
      }
    })
    .filter(Boolean);
}
