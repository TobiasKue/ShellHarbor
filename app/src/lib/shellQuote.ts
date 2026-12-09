// Quoting of dropped file paths for the shell, like Terminal.app does on macOS.

const SAFE = /^[A-Za-z0-9_\-./~+@%:,=]+$/;

/** POSIX shells: backslash before every character that is not plainly safe. */
export function shellQuote(path: string, windows = false): string {
  if (SAFE.test(path)) return path;
  if (windows) return `"${path.replace(/"/g, '`"')}"`;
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
