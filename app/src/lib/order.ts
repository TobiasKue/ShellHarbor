// Manual sidebar order (projects, worktrees, terminals): pure helpers.

/**
 * Sorts `items` by a saved key order. Items missing from `order` (new ones) keep
 * their original relative order and go to the end; keys in `order` without an
 * item (removed ones) are ignored.
 */
export function applyOrder<T>(items: readonly T[], key: (x: T) => string, order: readonly string[]): T[] {
  if (!order.length) return [...items];
  const rank = new Map(order.map((k, i) => [k, i]));
  return items
    .map((x, i) => ({ x, i, r: rank.get(key(x)) }))
    .sort((a, b) => byRank(a.r, b.r, a.i - b.i))
    .map((e) => e.x);
}

/**
 * Moves `key` so it sits before (or after) `target`. Returns the list unchanged
 * (same reference) if either key is unknown or nothing moves.
 */
export function moveKey(keys: readonly string[], key: string, target: string, after: boolean): readonly string[] {
  if (key === target || !keys.includes(key) || !keys.includes(target)) return keys;
  const rest = keys.filter((k) => k !== key);
  const at = rest.indexOf(target) + (after ? 1 : 0);
  const next = [...rest.slice(0, at), key, ...rest.slice(at)];
  return next.every((k, i) => k === keys[i]) ? keys : next;
}

/** Moves `key` one step up (-1) or down (+1); unchanged at the edges. */
export function stepKey(keys: readonly string[], key: string, delta: -1 | 1): readonly string[] {
  const i = keys.indexOf(key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= keys.length) return keys;
  return moveKey(keys, key, keys[j], delta > 0);
}

/** Compares by an optional rank (unranked last), then by a tiebreaker. */
export function byRank(ra: number | undefined, rb: number | undefined, tie: number): number {
  const a = ra ?? Infinity;
  const b = rb ?? Infinity;
  return a === b ? tie : a < b ? -1 : 1;
}
