// Gitea pull requests in the UI: start values of the "create pull request" dialog, review
// comments grouped for the Review tab, and the summary typed into a Claude terminal. Pure
// functions; the dialog is `CreatePrDialog.tsx`, the list `ReviewComments.tsx`.

import type { AgentStatus, ForgeInfo, ReviewComment } from "../api";

/**
 * Can a pull request be created for the worktree? Its origin is on a configured Gitea host and
 * its branch has no open pull request (a merged or closed one may be followed by a new one).
 */
export function canCreatePr(info: ForgeInfo | null | undefined): boolean {
  return !!info && info.pr?.state !== "open";
}

/** Title from a branch name: `feature/checkout-form` → "Checkout form", `ABC-12-fix-login` → "ABC-12: Fix login". */
export function titleFromBranch(branch: string): string {
  const last = branch.split("/").filter(Boolean).pop() ?? branch;
  const ticket = /^([A-Za-z][A-Za-z0-9]*-\d+)(?:[-_ ]+(.*))?$/.exec(last);
  const words = (ticket ? (ticket[2] ?? "") : last).replace(/[-_]+/g, " ").trim();
  const sentence = words ? words[0].toUpperCase() + words.slice(1) : "";
  if (ticket) return sentence ? `${ticket[1].toUpperCase()}: ${sentence}` : ticket[1].toUpperCase();
  return sentence || branch;
}

/**
 * Title and description from the branch and its commits since the merge base: one commit gives
 * the title, several are listed in the description under a title from the branch name.
 */
export function prefillPr(branch: string, subjects: string[]): { title: string; body: string } {
  const list = subjects.map((s) => s.trim()).filter(Boolean);
  if (list.length === 1) return { title: list[0], body: "" };
  return { title: titleFromBranch(branch), body: list.map((s) => `- ${s}`).join("\n") };
}

export interface CommentLine {
  line: number;
  oldSide: boolean;
  comments: ReviewComment[];
}

export interface CommentFile {
  path: string;
  lines: CommentLine[];
}

/** Comments grouped by file and line, in the order given (the backend sorts them). */
export function groupComments(comments: ReviewComment[]): CommentFile[] {
  const files: CommentFile[] = [];
  for (const c of comments) {
    let f = files.find((x) => x.path === c.path);
    if (!f) files.push((f = { path: c.path, lines: [] }));
    let l = f.lines.find((x) => x.line === c.line && x.oldSide === c.oldSide);
    if (!l) f.lines.push((l = { line: c.line, oldSide: c.oldSide, comments: [] }));
    l.comments.push(c);
  }
  return files;
}

/** Comments still to act on: neither outdated nor resolved. */
export function openComments(comments: ReviewComment[]): ReviewComment[] {
  return comments.filter((c) => !c.outdated && !c.resolved);
}

const MAX_BODY = 400;

function oneLine(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > MAX_BODY ? s.slice(0, MAX_BODY - 1) + "…" : s;
}

/** Compact text for Claude: one line per comment, `file:line (author): comment`. */
export function commentsSummary(number: number, comments: ReviewComment[]): string {
  const lines = comments.map(
    (c) => `- ${c.path}:${c.line}${c.oldSide ? " (old side)" : ""} (${c.author || "?"}): ${oneLine(c.body)}`,
  );
  return [`Review comments on pull request #${number}:`, ...lines].join("\n");
}

/**
 * Bytes typed into a terminal for `text`, never with a final Enter. With bracketed paste on
 * (Claude Code turns it on) line breaks stay inside the paste; without it they would submit, so
 * the lines are joined.
 */
export function pasteBytes(text: string, bracketed: boolean): string {
  // Foreign text: no control characters (ESC, Ctrl-C, C1 ...) besides line breaks and tabs, so it
  // can neither end the paste (also not a marker assembled around a removed one) nor send keys.
  const lines = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "").split(/\r?\n|\r/);
  if (!bracketed)
    return lines
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
  return "\x1b[200~" + lines.join("\r") + "\x1b[201~";
}

/**
 * The Claude terminal of a worktree to type into: the active terminal if Claude runs there,
 * else the one with the most recent activity. Ended sessions do not count.
 */
export function pickClaudeSession(
  sessionIds: number[],
  agents: Record<number, AgentStatus | undefined>,
  activeId: number | undefined,
): number | null {
  const claude = sessionIds.filter((id) => agents[id]?.agent === "claude" && agents[id]?.state !== "ended");
  if (activeId !== undefined && claude.includes(activeId)) return activeId;
  let best: number | null = null;
  for (const id of claude) if (best === null || agents[id]!.activity > agents[best]!.activity) best = id;
  return best;
}
