import { describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import { shareState } from "./share";

interface S {
  wt: Record<string, number>;
  local: number;
}

function setup() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
  const sent: string[] = [];
  const store = createStore<S>(() => ({ wt: {}, local: 0 }));
  const receive = shareState(store, {
    key: "k",
    pick: (s) => ({ wt: s.wt }),
    changed: (s, p) => s.wt !== p.wt,
    storage,
    send: (_k, v) => void sent.push(v),
  });
  return { data, sent, store, receive };
}

describe("shared state", () => {
  it("writes and sends own changes, not local-only ones", () => {
    const { data, sent, store } = setup();
    store.setState({ local: 1 });
    expect(sent).toEqual([]);
    store.setState({ wt: { a: 1 } });
    expect(data.get("k")).toBe('{"wt":{"a":1}}');
    expect(sent).toEqual(['{"wt":{"a":1}}']);
    store.setState({ wt: { a: 1 } }); // new object, same content
    expect(sent.length).toBe(1);
  });

  it("applies values of other windows without echoing them", () => {
    const { sent, store, receive } = setup();
    receive('{"wt":{"b":2}}');
    expect(store.getState()).toEqual({ wt: { b: 2 }, local: 0 });
    expect(sent).toEqual([]);
    receive("not json");
    receive("null");
    expect(store.getState().wt).toEqual({ b: 2 });
    store.setState({ wt: { b: 3 } });
    expect(sent).toEqual(['{"wt":{"b":3}}']);
  });
});
