// Pull request and CI state of a worktree's branch (Gitea): colours, tooltip, notifications and
// the polling rhythm. Pure functions; the polling itself lives in `integrations.ts`.

import type { CiInfo, ForgeInfo, GitStatus, PullInfo } from "../api";
import { t } from "../i18n";

/** Normal poll interval of a visible worktree. */
export const POLL_MS = 60_000;
/** Longest wait after repeated errors. */
export const MAX_BACKOFF_MS = 15 * 60_000;

/** Delay before the next poll: the normal interval, doubled per consecutive error. */
export function pollDelay(failures: number): number {
  if (failures <= 0) return POLL_MS;
  return Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** Math.min(failures, 10));
}

/** Colour class of the PR chip. */
export function prTone(pr: PullInfo): "open" | "draft" | "merged" | "closed" {
  return pr.state === "open" && pr.draft ? "draft" : pr.state;
}

/** Small mark after the PR number: the review decision. */
export function reviewMark(pr: PullInfo): string {
  if (pr.state !== "open") return "";
  return pr.review === "approved" ? "✓" : pr.review === "changesRequested" ? "±" : "";
}

export function ciFailing(ci: CiInfo | null | undefined): boolean {
  return ci?.state === "failure" || ci?.state === "error";
}

/** Colour class of the CI dot. */
export function ciTone(ci: CiInfo): "ok" | "pending" | "fail" {
  return ciFailing(ci) ? "fail" : ci.state === "pending" ? "pending" : "ok";
}

function prStateText(pr: PullInfo): string {
  if (pr.state === "open") return pr.draft ? t("forge.pr.draft") : t("forge.pr.open");
  return pr.state === "merged" ? t("forge.pr.merged") : t("forge.pr.closed");
}

function reviewText(pr: PullInfo): string {
  return pr.review === "approved"
    ? t("forge.review.approved")
    : pr.review === "changesRequested"
      ? t("forge.review.changesRequested")
      : t("forge.review.pending");
}

export function ciText(ci: CiInfo): string {
  return t(`forge.ci.${ci.state}`);
}

/** Tooltip of the PR chip. */
export function prTooltip(info: ForgeInfo, pr: PullInfo): string {
  const lines = [`#${pr.number} ${pr.title}`, `${prStateText(pr)} · ${info.repo}`];
  if (pr.state === "open") {
    const parts = [reviewText(pr)];
    if (pr.reviewComments) parts.push(t("forge.reviewComments", { count: pr.reviewComments }));
    lines.push(parts.join(" · "));
  }
  if (info.ci) lines.push(`${t("forge.ci")}: ${ciText(info.ci)}`);
  lines.push(t("forge.openPr"));
  return lines.join("\n");
}

/** Tooltip of the CI dot: overall state and each check. */
export function ciTooltip(ci: CiInfo): string {
  const lines = [`${t("forge.ci")}: ${ciText(ci)} (${ci.sha.slice(0, 7)})`];
  for (const c of ci.checks) lines.push(`${c.state === "success" ? "✓" : c.state === "pending" ? "…" : "✗"} ${c.name}`);
  if (ci.url) lines.push(t("forge.openCi"));
  return lines.join("\n");
}

export type ForgeEvent =
  | { kind: "ciFailed"; sha: string }
  | { kind: "changesRequested"; number: number }
  | { kind: "newReview"; number: number };

/**
 * What is worth a notification between two polls of the same worktree. Nothing on the first
 * poll (`prev` undefined) or after the branch changed; CI only when a run newly turned red.
 */
export function forgeEvents(prev: ForgeInfo | null | undefined, next: ForgeInfo | null): ForgeEvent[] {
  if (!prev || !next || prev.branch !== next.branch) return [];
  const out: ForgeEvent[] = [];
  if (next.ci && ciFailing(next.ci) && !(ciFailing(prev.ci) && prev.ci?.sha === next.ci.sha))
    out.push({ kind: "ciFailed", sha: next.ci.sha });
  const a = prev.pr;
  const b = next.pr;
  if (a && b && a.number === b.number && b.state === "open") {
    if (b.review === "changesRequested" && a.review !== "changesRequested")
      out.push({ kind: "changesRequested", number: b.number });
    else if (b.reviews > a.reviews) out.push({ kind: "newReview", number: b.number });
  }
  return out;
}

/** Did a push (fewer commits ahead) or a fetch (behind or upstream changed) happen? */
export function pushOrFetchSeen(prev: GitStatus | undefined, next: GitStatus | undefined): boolean {
  if (!prev || !next || prev.branch !== next.branch) return false;
  return next.ahead < prev.ahead || next.behind !== prev.behind || next.upstream !== prev.upstream;
}
