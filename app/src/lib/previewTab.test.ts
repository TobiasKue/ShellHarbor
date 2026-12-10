import { describe, expect, it } from "vitest";
import { placeItem, replacedPreview } from "./previewTab";

const clean = () => false;
type It = { key: string; preview?: boolean };
const a0: It[] = [{ key: "a", preview: true }];

describe("preview tabs", () => {
  it("replaces the preview tab in place", () => {
    const a = placeItem<It>([{ key: "x" }], { key: "a" }, true, clean);
    expect(a).toEqual([{ key: "x" }, { key: "a", preview: true }]);
    const b = placeItem<It>(a, { key: "b" }, true, clean);
    expect(b).toEqual([{ key: "x" }, { key: "b", preview: true }]);
    expect(replacedPreview(a, b)).toEqual(["a", "b"]);
  });

  it("keeps a dirty preview and pins an item opened for good", () => {
    const a = a0;
    expect(placeItem<It>(a, { key: "b" }, true, (k) => k === "a")).toEqual([
      { key: "a", preview: true },
      { key: "b", preview: true },
    ]);
    expect(placeItem<It>(a, { key: "a" }, false, clean)).toEqual([{ key: "a", preview: false }]);
    expect(placeItem<It>(a, { key: "a" }, true, clean)).toBe(a);
    expect(placeItem<It>(a, { key: "c" }, false, clean)).toEqual([
      { key: "a", preview: true },
      { key: "c", preview: false },
    ]);
  });

  it("reports no replacement when tabs were added or closed", () => {
    expect(replacedPreview<It>([{ key: "a" }], [{ key: "a" }, { key: "b", preview: true }])).toBeNull();
  });
});
