import { describe, expect, it } from "vitest";
import { replaySize } from "./replay";

describe("replay markers", () => {
  it("reads the size the following output was written for", () => {
    expect(replaySize("size;120;40")).toEqual({ cols: 120, rows: 40 });
    expect(replaySize("size;0;40")).toBeNull();
    expect(replaySize("size;120")).toBeNull();
    expect(replaySize("replayed")).toBeNull();
  });
});
