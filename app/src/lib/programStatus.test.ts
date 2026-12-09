import { describe, expect, it } from "vitest";
import { cleanTitle, parseProgramReport, ProgramStatus } from "./programStatus";

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

describe("parseProgramReport", () => {
  it("reads what Codex CLI sends", () => {
    expect(parseProgramReport("state=idle:app=codex")).toEqual({ state: "idle", id: "", app: "codex" });
    expect(parseProgramReport("state=blocked:app=codex:kind=question:id=startup/update")).toEqual({
      state: "blocked",
      id: "startup/update",
      app: "codex",
      kind: "question",
    });
    expect(parseProgramReport("state=clear")).toEqual({ state: "clear", id: "" });
  });

  it("follows the spec on odd input", () => {
    expect(parseProgramReport("?")).toBeNull(); // feature query
    expect(parseProgramReport("state=sleeping")).toBeNull();
    // Malformed pairs are skipped, unknown kinds dropped, kind only on blocked, last key wins.
    expect(parseProgramReport(" state = working : junk : kind=permission : app=a b : state=blocked:kind=nope")).toEqual(
      { state: "blocked", id: "" },
    );
    expect(parseProgramReport("state=working:kind=permission:progress=40")).toEqual({
      state: "working",
      id: "",
      progress: 40,
    });
    expect(parseProgramReport(`state=done:title=${b64("Tests passed ✓")}`)?.title).toBe("Tests passed ✓");
    // Bad base64 or control characters discard the whole report.
    expect(parseProgramReport("state=done:msg=a")).toBeNull();
    expect(parseProgramReport("state=done:msg=%%%")).toEqual({ state: "done", id: "" }); // pair skipped
    expect(parseProgramReport(`state=done:msg=${b64("a\u001b[31m")}`)).toBeNull();
  });
});

describe("ProgramStatus", () => {
  const tracker = () => {
    let now = 100;
    const p = new ProgramStatus(() => now);
    return { p, tick: (s = 10) => (now += s) };
  };

  it("maps a Codex turn: working, waiting for approval, finished", () => {
    const { p, tick } = tracker();
    expect(p.status()).toBeNull();
    p.apply("state=idle:app=codex");
    expect(p.status("⠋ shop")).toMatchObject({ agent: "codex", state: "idle", title: "shop", sessionId: "codex:1" });
    tick();
    p.apply("state=working:app=codex");
    expect(p.status()).toMatchObject({ state: "working", turnStarted: 110, activity: 110 });
    tick();
    p.apply("state=blocked:app=codex:kind=permission");
    expect(p.status()).toMatchObject({ state: "waiting", detail: "permission", turnStarted: 110 });
    tick();
    p.apply("state=working:app=codex");
    p.apply("state=idle:app=codex");
    p.apply("state=idle:app=codex"); // repeated idle keeps the finished turn
    expect(p.status()).toMatchObject({ state: "done", detail: "done" });
    p.apply("state=clear"); // Codex exits
    expect(p.status()).toBeNull();
    p.apply("state=idle:app=codex");
    expect(p.status()).toMatchObject({ state: "idle", sessionId: "codex:2" });
  });

  it("a blocked sub-record (startup dialog) wins over the root, clear by id removes it", () => {
    const { p } = tracker();
    p.apply("state=idle:app=codex");
    p.apply("state=blocked:app=codex:kind=question:id=startup/update");
    expect(p.status()).toMatchObject({ state: "waiting", detail: "question" });
    p.apply("state=clear:id=startup");
    expect(p.status()).toMatchObject({ state: "idle" });
  });

  it("blocked without kind waits for input; error and done count as finished", () => {
    const { p } = tracker();
    p.apply("state=blocked:app=tool");
    expect(p.status()).toMatchObject({ agent: "tool", state: "waiting", detail: "input" });
    p.apply("state=error:app=tool");
    expect(p.status()).toMatchObject({ state: "done", detail: "error" });
  });

  it("drops stale records when the program is gone, keeps done", () => {
    const { p } = tracker();
    p.apply("state=working:app=codex");
    expect(p.programGone()).toBe(true);
    expect(p.status()).toBeNull();
    p.apply("state=done:app=brew");
    expect(p.programGone()).toBe(false);
    expect(p.status()).toMatchObject({ state: "done" });
  });

  it("ignores reports that do not parse", () => {
    const { p } = tracker();
    expect(p.apply("?")).toBe(false);
    expect(p.status()).toBeNull();
  });
});

describe("cleanTitle", () => {
  it("strips the spinner of Codex's terminal title", () => {
    expect(cleanTitle("⠹ my-project")).toBe("my-project");
    expect(cleanTitle("work")).toBe("work");
    expect(cleanTitle(undefined)).toBe("");
  });
});
