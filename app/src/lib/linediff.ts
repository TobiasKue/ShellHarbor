// Line diff (Myers) between a base text and a changed text, reduced to what a view needs:
// which lines of the changed text are new or modified, and where base lines were removed.

export interface LineChanges {
  /** 0-based ranges [start, end] (inclusive) of lines in the changed text that differ from base. */
  changed: [number, number][];
  /** 0-based line indices in the changed text before which base lines were removed. */
  removedBefore: number[];
}

/** Beyond this many differing lines the view marks everything as changed instead. */
const MAX_EDITS = 4000;

/** Matched line pairs (base index, changed index) in order, or null if the texts differ too much. */
function lcsPairs(a: number[], b: number[]): [number, number][] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] keeps v for k in [-d-1, d+1] (index k + d + 1): memory grows with the edits only.
  const trace: Int32Array[] = [];
  let done = false;
  for (let d = 0; d <= max && !done; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        done = true;
        break;
      }
    }
  }
  if (!done) return null;
  // Walk back from the end: each step d came from diagonal prevK of step d-1.
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vd = trace[d];
    const at = (k: number) => vd[k + d + 1];
    const k = x - y;
    if (d === 0) {
      while (x > 0 && y > 0) pairs.push([--x, --y]);
      break;
    }
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    const startX = prevK === k + 1 ? prevX : prevX + 1;
    const startY = startX - k;
    while (x > startX && y > startY) pairs.push([--x, --y]);
    x = prevX;
    y = prevY;
  }
  return pairs.reverse();
}

export function lineChanges(base: string, changed: string): LineChanges {
  const ids = new Map<string, number>();
  const id = (l: string) => {
    let v = ids.get(l);
    if (v === undefined) ids.set(l, (v = ids.size));
    return v;
  };
  const a = base === "" ? [] : base.split("\n").map(id);
  const b = changed === "" ? [] : changed.split("\n").map(id);
  const pairs = lcsPairs(a, b);
  const out: LineChanges = { changed: [], removedBefore: [] };
  if (!pairs) {
    if (b.length) out.changed.push([0, b.length - 1]);
    return out;
  }
  let pa = 0;
  let pb = 0;
  const flush = (na: number, nb: number) => {
    if (nb > pb) out.changed.push([pb, nb - 1]);
    else if (na > pa) out.removedBefore.push(pb);
  };
  for (const [ia, ib] of pairs) {
    flush(ia, ib);
    pa = ia + 1;
    pb = ib + 1;
  }
  flush(a.length, b.length);
  return out;
}
