// Git conflict markers in a file's text (merge style and diff3 style).

export interface Conflict {
  /** 0-based line indices. */
  start: number; // <<<<<<<
  base: number | null; // ||||||| (diff3 only)
  sep: number; // =======
  end: number; // >>>>>>>
}

export type Resolution = "ours" | "theirs" | "both" | "base";

export function parseConflicts(lines: string[]): Conflict[] {
  const out: Conflict[] = [];
  let cur: Partial<Conflict> | null = null;
  lines.forEach((line, i) => {
    if (line.startsWith("<<<<<<<")) cur = { start: i, base: null };
    else if (cur && line.startsWith("|||||||") && cur.sep === undefined) cur.base = i;
    else if (cur && line.startsWith("=======") && cur.sep === undefined) cur.sep = i;
    else if (cur && line.startsWith(">>>>>>>") && cur.sep !== undefined) {
      out.push({ ...(cur as Conflict), end: i });
      cur = null;
    }
  });
  return out;
}

/** The lines that replace the conflict block for a resolution. */
export function resolvedLines(lines: string[], c: Conflict, how: Resolution): string[] {
  const ours = lines.slice(c.start + 1, c.base ?? c.sep);
  const base = c.base !== null ? lines.slice(c.base + 1, c.sep) : [];
  const theirs = lines.slice(c.sep + 1, c.end);
  if (how === "ours") return ours;
  if (how === "theirs") return theirs;
  if (how === "base") return base;
  return [...ours, ...theirs];
}

export function resolve(text: string, index: number, how: Resolution): string {
  const lines = text.split("\n");
  const c = parseConflicts(lines)[index];
  if (!c) return text;
  lines.splice(c.start, c.end - c.start + 1, ...resolvedLines(lines, c, how));
  return lines.join("\n");
}
