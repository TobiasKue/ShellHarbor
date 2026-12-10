// Preview tabs, as in VS Code, Visual Studio or Rider: one tab that the next preview replaces.

interface Item {
  key: string;
  preview?: boolean;
}

/**
 * The tab list after opening `item`. An item already open stays where it is (opened for good,
 * it stops being a preview). A new preview takes the place of the current preview tab unless
 * that one is dirty; otherwise new items are appended.
 */
export function placeItem<T extends Item>(
  items: T[],
  item: T,
  preview: boolean,
  isDirty: (key: string) => boolean,
): T[] {
  const at = items.findIndex((i) => i.key === item.key);
  if (at >= 0) {
    if (preview || !items[at].preview) return items;
    return items.map((i, n) => (n === at ? { ...i, preview: false } : i));
  }
  const next = { ...item, preview };
  if (preview) {
    const old = items.findIndex((i) => i.preview && !isDirty(i.key));
    if (old >= 0) return items.map((i, n) => (n === old ? next : i));
  }
  return [...items, next];
}

/** The preview tab that `next` replaced in place of `prev`, if any: `[old key, new key]`. */
export function replacedPreview<T extends Item>(prev: T[], next: T[]): [string, string] | null {
  if (prev.length !== next.length) return null;
  for (let n = 0; n < prev.length; n++)
    if (prev[n].key !== next[n].key && prev[n].preview && next[n].preview) return [prev[n].key, next[n].key];
  return null;
}
