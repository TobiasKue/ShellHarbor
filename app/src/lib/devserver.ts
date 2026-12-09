// Local dev-server URLs in terminal output ("Local: http://localhost:5173/",
// "Now listening on: http://localhost:5000", "Running on http://127.0.0.1:8000" …).

/** Cheap prefilter: only text containing one of these is parsed at all. */
const HINT = /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]/i;

// CSI (incl. private modes), OSC (BEL or ST terminated), other two-byte escapes.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

// Scheme, loopback host, explicit port, optional path; must not continue with a word char
// (so "localhost:51" in the middle of "localhost:5173" never matches). The path stops at a
// backslash: logs often print strings with escaped line ends ("http://localhost:8026/\r\n"),
// and a browser would turn "\r\n" into the path "/r/n".
const URL_RE = /\bhttps?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?![\w:])((?:\/[^\s"'<>`|\\]*)?)/gi;

export interface DevUrl {
  /** Normalised URL to open (0.0.0.0 and [::] become localhost). */
  url: string;
  port: number;
}

/**
 * Local dev-server URLs in already ANSI-stripped text, in order, one per port (the first
 * URL of a port wins: Vite prints "Local:" before anything else).
 */
export function findDevUrls(text: string): DevUrl[] {
  if (!HINT.test(text)) return [];
  const out: DevUrl[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const port = Number(m[2]);
    if (port < 1 || port > 65535 || out.some((u) => u.port === port)) continue;
    const scheme = m[0].slice(0, m[0].indexOf(":")).toLowerCase();
    let host = m[1].toLowerCase();
    if (host === "0.0.0.0" || host === "[::]") host = "localhost";
    // Sentence punctuation or closing brackets after the URL are not part of it.
    let path = m[3].replace(/[.,;:!?)\]}]+$/, "");
    if (path === "/") path = "";
    out.push({ url: `${scheme}://${host}:${port}${path}`, port });
  }
  return out;
}

/** Short label for a chip: "localhost:5173", with "https" kept visible. */
export function devUrlLabel(url: string): string {
  const m = /^(https?):\/\/([^/]+)/.exec(url);
  if (!m) return url;
  return m[1] === "https" ? `https://${m[2]}` : m[2];
}

const MAX_PENDING = 4096;

/**
 * Streaming scanner for one terminal: feeds decoded output, parses only complete lines
 * (so a URL split across chunks is never read half) and only when the text contains a
 * loopback host. Carries at most a few KB of the unfinished last line.
 */
export class DevUrlScanner {
  private pending = "";

  feed(text: string): DevUrl[] {
    const nl = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
    if (nl < 0) {
      this.pending = (this.pending + text).slice(-MAX_PENDING);
      return [];
    }
    const complete = this.pending + text.slice(0, nl);
    this.pending = text.slice(nl + 1).slice(-MAX_PENDING);
    if (!HINT.test(complete)) return [];
    return findDevUrls(stripAnsi(complete));
  }
}
