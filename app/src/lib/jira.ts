// Jira Cloud issues of worktrees: types (see `src-tauri/src/integrations/jira.rs`), chip colours
// and tooltip, branch names and the Claude prompt for "new worktree from ticket". Pure functions;
// the polling and the dialogs live in `jira.ts`, `TicketChip.tsx` and `TicketWorktreeDialog.tsx`.

import { t } from "../i18n";

/** A configured Jira Cloud site; the token itself never reaches the web view. */
export interface JiraSite {
  site: string;
  email: string;
  tokenSet: boolean;
  accountId: string | null;
}

export interface JiraUser {
  accountId: string;
  displayName: string;
}

/** Status category of Jira: to do, in progress, done. */
export type JiraCategory = "new" | "indeterminate" | "done" | "undefined";

export interface JiraIssue {
  site: string;
  key: string;
  url: string;
  summary: string;
  status: string;
  category: JiraCategory;
  issueType: string;
  priority: string | null;
  assignee: JiraUser | null;
}

export interface JiraTransition {
  id: string;
  name: string;
  /** Target status. */
  to: string;
  category: JiraCategory;
}

export interface TicketFile {
  /** Relative to the worktree. */
  path: string;
  key: string;
  summary: string;
  url: string;
}

/** Colour class of the chip's status dot. */
export function statusTone(category: JiraCategory): "todo" | "progress" | "done" | "unknown" {
  return category === "new"
    ? "todo"
    : category === "indeterminate"
      ? "progress"
      : category === "done"
        ? "done"
        : "unknown";
}

/** Tooltip of the ticket chip: summary, status, type, priority, assignee. */
export function ticketTooltip(issue: JiraIssue, error?: string): string {
  const lines = [`${issue.key}: ${issue.summary}`, `${t("jira.status")}: ${issue.status}`];
  if (issue.issueType) lines.push(`${t("jira.type")}: ${issue.issueType}`);
  if (issue.priority) lines.push(`${t("jira.priority")}: ${issue.priority}`);
  lines.push(`${t("jira.assignee")}: ${issue.assignee?.displayName ?? t("jira.unassigned")}`);
  lines.push("", t("jira.chipHint"));
  if (error) lines.push("", t("jira.error", { error }));
  return lines.join("\n");
}

const UMLAUTS: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ß: "ss", æ: "ae", ø: "oe", å: "aa" };

/** Lower-case ASCII words joined by dashes, cut at a word end within `max` characters. */
export function slugify(text: string, max = 40): string {
  const ascii = text
    .toLowerCase()
    .replace(/[äöüßæøå]/g, (c) => UMLAUTS[c])
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
  const slug = ascii.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug.length <= max) return slug;
  const cut = slug.slice(0, max + 1);
  const end = cut.lastIndexOf("-");
  return (end > 0 ? cut.slice(0, end) : slug.slice(0, max)).replace(/-+$/, "");
}

/** Proposed branch of a ticket: `feature/<KEY>-<slug of the summary>`. */
export function ticketBranch(key: string, summary: string): string {
  const slug = slugify(summary);
  return slug ? `feature/${key}-${slug}` : `feature/${key}`;
}

/** Whether git accepts `name` as a branch name (the common rules of `git check-ref-format`). */
export function validBranch(name: string): boolean {
  if (!name || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.endsWith(".lock") || name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (/[\x00-\x20~^:?*[\\\x7f]/.test(name)) return false;
  return !name.split("/").some((part) => part.startsWith("."));
}

/**
 * First prompt for Claude Code in a worktree made from a ticket. With the ticket file the title
 * is read from there and not typed into the shell at all.
 */
export function claudePrompt(key: string, summary: string, file: string | null): string {
  return file
    ? `Work on the Jira issue ${key}. The ticket (title, description and details) is in ${file}; do not commit that file.`
    : `Work on the Jira issue ${key}: ${summary}.`;
}

/** Transitions as menu entries: the target status, with the transition's name if it differs. */
export function transitionLabel(tr: JiraTransition): string {
  return tr.name && tr.name.toLowerCase() !== tr.to.toLowerCase() ? `${tr.to} (${tr.name})` : tr.to;
}
