// Targets of explicit OSC 8 hyperlinks (`ESC ] 8 ; ; uri ST text ESC ] 8 ; ; ST`) in terminal output.

import { parseOsc7 } from "./cwd";

export type HyperlinkTarget = { kind: "url"; url: string } | { kind: "file"; path: string };

/** What an OSC 8 link may open: web pages and local files; any other scheme is ignored. */
export function classifyHyperlink(uri: string): HyperlinkTarget | null {
  const u = uri.trim();
  if (/^https?:\/\/\S/i.test(u)) return { kind: "url", url: u };
  if (/^file:\/\//i.test(u)) {
    const path = parseOsc7("file://" + u.slice(7));
    return path ? { kind: "file", path } : null;
  }
  return null;
}
