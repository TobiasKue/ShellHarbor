// Current directory of a shell, reported via OSC 7 (`ESC ] 7 ; file://host/path BEL`).

/** Path from an OSC 7 payload, or null if it is not a local file URL. */
export function parseOsc7(data: string): string | null {
  // The host part is not checked: the app cannot tell its own host name from a remote one.
  // After ssh to another machine the reported paths simply do not exist here, and link
  // resolution falls back to the session's own directories.
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!m) return null;
  try {
    const path = decodeURIComponent(m[1]);
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
  } catch {
    return null;
  }
}

/** Files a terminal link may refer to, most likely first. */
export function fileLinkCandidates(path: string, dirs: { shell?: string; worktree?: string; start: string }): string[] {
  if (path.startsWith("/")) return [path];
  const clean = path.replace(/^\.\//, "");
  const bases = [dirs.shell, dirs.worktree, dirs.start].filter((d): d is string => !!d);
  return [...new Set(bases.map((b) => `${b === "/" ? "" : b}/${clean}`))];
}
