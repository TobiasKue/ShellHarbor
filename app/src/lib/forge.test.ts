import { beforeEach, describe, expect, it } from "vitest";
import type { CiInfo, ForgeInfo, GitStatus, PullInfo } from "../api";
import { setLang } from "../i18n";
import {
  MAX_BACKOFF_MS,
  POLL_MS,
  ciTone,
  ciTooltip,
  forgeEvents,
  pollDelay,
  prTone,
  prTooltip,
  pushOrFetchSeen,
  reviewMark,
} from "./forge";

beforeEach(() => setLang("en"));

const pr = (more: Partial<PullInfo> = {}): PullInfo => ({
  number: 12,
  title: "Checkout",
  state: "open",
  draft: false,
  url: "https://git.example.com/acme/web/pulls/12",
  review: "pending",
  reviews: 0,
  reviewComments: 0,
  ...more,
});

const ci = (state: CiInfo["state"], sha = "abc1234567"): CiInfo => ({
  state,
  url: "https://git.example.com/acme/web/actions/runs/1",
  checks: [
    { name: "build", state: "success" },
    { name: "test", state },
  ],
  sha,
});

const info = (more: Partial<ForgeInfo> = {}): ForgeInfo => ({
  host: "https://git.example.com",
  repo: "acme/web",
  branch: "feature/checkout",
  pr: pr(),
  ci: ci("pending"),
  ...more,
});

const status = (more: Partial<GitStatus> = {}): GitStatus => ({
  branch: "feature/checkout",
  upstream: "origin/feature/checkout",
  ahead: 0,
  behind: 0,
  changed: 0,
  untracked: 0,
  conflicted: 0,
  ...more,
});

describe("forge display", () => {
  it("colours the chip by state", () => {
    expect(prTone(pr())).toBe("open");
    expect(prTone(pr({ draft: true }))).toBe("draft");
    expect(prTone(pr({ state: "merged" }))).toBe("merged");
    expect(prTone(pr({ state: "closed", draft: true }))).toBe("closed");
    expect(ciTone(ci("success"))).toBe("ok");
    expect(ciTone(ci("pending"))).toBe("pending");
    expect(ciTone(ci("failure"))).toBe("fail");
    expect(ciTone(ci("error"))).toBe("fail");
  });

  it("marks the review decision of open pull requests only", () => {
    expect(reviewMark(pr({ review: "approved" }))).toBe("✓");
    expect(reviewMark(pr({ review: "changesRequested" }))).toBe("±");
    expect(reviewMark(pr())).toBe("");
    expect(reviewMark(pr({ review: "approved", state: "merged" }))).toBe("");
  });

  it("describes pull request and CI in the tooltips", () => {
    const i = info({ pr: pr({ review: "changesRequested", reviewComments: 3 }), ci: ci("failure") });
    expect(prTooltip(i, i.pr!).split("\n")).toEqual([
      "#12 Checkout",
      "Open · acme/web",
      "Changes requested · 3 review comments",
      "CI: failed",
      "Click: open the pull request in a browser tab",
    ]);
    expect(ciTooltip(ci("failure")).split("\n")).toEqual([
      "CI: failed (abc1234)",
      "✓ build",
      "✗ test",
      "Click: open the CI page in a browser tab",
    ]);
    setLang("de");
    expect(
      prTooltip(i, pr({ state: "merged" }))
        .split("\n")
        .slice(1, 3),
    ).toEqual(["Gemergt · acme/web", "CI: fehlgeschlagen"]);
  });
});

describe("forge notifications", () => {
  it("stays quiet on the first poll and after a branch switch", () => {
    expect(forgeEvents(undefined, info({ ci: ci("failure") }))).toEqual([]);
    expect(forgeEvents(info({ branch: "main" }), info({ ci: ci("failure") }))).toEqual([]);
  });

  it("reports CI that newly turned red, once per commit", () => {
    expect(forgeEvents(info(), info({ ci: ci("failure") }))).toEqual([{ kind: "ciFailed", sha: "abc1234567" }]);
    expect(forgeEvents(info({ ci: null }), info({ ci: ci("error") }))).toHaveLength(1);
    expect(forgeEvents(info({ ci: ci("failure") }), info({ ci: ci("failure") }))).toEqual([]);
    expect(forgeEvents(info({ ci: ci("failure") }), info({ ci: ci("failure", "def") }))).toHaveLength(1);
    expect(forgeEvents(info({ ci: ci("failure") }), info({ ci: ci("success") }))).toEqual([]);
  });

  it("reports change requests and new reviews of the same open pull request", () => {
    expect(forgeEvents(info(), info({ pr: pr({ review: "changesRequested", reviews: 1 }) }))).toEqual([
      { kind: "changesRequested", number: 12 },
    ]);
    expect(forgeEvents(info({ pr: pr({ reviews: 1 }) }), info({ pr: pr({ review: "approved", reviews: 2 }) }))).toEqual(
      [{ kind: "newReview", number: 12 }],
    );
    // Still changes requested, one more review: a new review.
    expect(
      forgeEvents(
        info({ pr: pr({ review: "changesRequested", reviews: 1 }) }),
        info({ pr: pr({ review: "changesRequested", reviews: 2 }) }),
      ),
    ).toEqual([{ kind: "newReview", number: 12 }]);
    expect(forgeEvents(info({ pr: pr({ number: 11 }) }), info({ pr: pr({ reviews: 3 }) }))).toEqual([]);
    expect(forgeEvents(info({ pr: null }), info())).toEqual([]);
  });
});

describe("forge polling", () => {
  it("backs off on errors up to a limit", () => {
    expect(pollDelay(0)).toBe(POLL_MS);
    expect(pollDelay(1)).toBe(2 * POLL_MS);
    expect(pollDelay(2)).toBe(4 * POLL_MS);
    expect(pollDelay(50)).toBe(MAX_BACKOFF_MS);
  });

  it("notices pushes and fetches in the git status", () => {
    expect(pushOrFetchSeen(status({ ahead: 2 }), status())).toBe(true);
    expect(pushOrFetchSeen(status(), status({ behind: 1 }))).toBe(true);
    expect(pushOrFetchSeen(status({ upstream: null }), status())).toBe(true);
    expect(pushOrFetchSeen(status(), status({ ahead: 1, changed: 3 }))).toBe(false);
    expect(pushOrFetchSeen(undefined, status())).toBe(false);
    expect(pushOrFetchSeen(status({ branch: "main", ahead: 3 }), status())).toBe(false);
  });
});
