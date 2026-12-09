// Keeps part of a zustand store in localStorage and in step with other windows of the app.
// Every change is written and sent; a value from another window replaces the shared part
// without being written or sent back (no ping-pong).

import type { StoreApi } from "zustand";

export interface ShareOptions<S> {
  key: string;
  /** The shared part of the state. */
  pick: (s: S) => object;
  /** Did the shared part change? (cheap reference checks) */
  changed: (s: S, prev: S) => boolean;
  storage: Pick<Storage, "getItem" | "setItem">;
  /** Tells the other windows; may be a no-op. */
  send: (key: string, value: string) => void;
}

/** Starts sharing; returns the receiver for values from other windows. */
export function shareState<S>(store: StoreApi<S>, o: ShareOptions<S>): (value: string) => void {
  let last = o.storage.getItem(o.key);
  let applying = false;
  store.subscribe((s, p) => {
    if (applying || !o.changed(s, p)) return;
    const json = JSON.stringify(o.pick(s));
    if (json === last) return;
    last = json;
    o.storage.setItem(o.key, json);
    o.send(o.key, json);
  });
  return (value) => {
    if (value === last) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    last = value;
    applying = true;
    try {
      store.setState(parsed as Partial<S>);
    } finally {
      applying = false;
    }
  };
}
