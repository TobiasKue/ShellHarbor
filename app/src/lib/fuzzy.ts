// Small fuzzy matcher: characters in order, rewards runs and word starts, and a
// match inside the file name beats one spread over the directories.

function greedy(q: string, t: string): number | null {
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of q) {
    if (ch === " ") continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    run = found === ti ? run + 1 : 1;
    score += run * 4;
    const prev = t[found - 1];
    const wordStart = found === 0 || prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === " ";
    if (wordStart && run === 1) score += 3;
    score -= Math.min(found - ti, 10) * 0.2;
    ti = found + 1;
  }
  return score;
}

export function fuzzyScore(query: string, text: string): number | null {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const full = greedy(q, t);
  if (full === null) return null;
  const name = greedy(q, t.slice(t.lastIndexOf("/") + 1));
  return Math.max(full, name === null ? -Infinity : name + q.length * 3) - text.length * 0.02;
}

export function fuzzyFilter<T>(items: T[], query: string, text: (t: T) => string, limit = 60): T[] {
  if (!query.trim()) return items.slice(0, limit);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const s = fuzzyScore(query, text(item));
    if (s !== null) scored.push({ item, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.item);
}
