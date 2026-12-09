import { describe, expect, it } from "vitest";
import { SIDEBAR_DEFAULT, clampSidebarWidth, loadSidebarWidth } from "./sidebarWidth";

describe("sidebar width", () => {
  it("stays between its limits and at most half the window", () => {
    expect(clampSidebarWidth(100, 1600)).toBe(180);
    expect(clampSidebarWidth(350.4, 1600)).toBe(350);
    expect(clampSidebarWidth(900, 1600)).toBe(640);
    expect(clampSidebarWidth(500, 800)).toBe(400);
    expect(clampSidebarWidth(500, 300)).toBe(180);
  });

  it("falls back to the default for missing or broken values", () => {
    expect(loadSidebarWidth({ getItem: () => null })).toBe(SIDEBAR_DEFAULT);
    expect(loadSidebarWidth({ getItem: () => "abc" })).toBe(SIDEBAR_DEFAULT);
    expect(loadSidebarWidth({ getItem: () => "320" })).toBe(320);
  });
});
