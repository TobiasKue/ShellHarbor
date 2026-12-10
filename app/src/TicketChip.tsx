// The Jira ticket of a worktree's branch on its secondary line (next to the Gitea chips): the key
// with a dot in the status category's colour and, unless a pull request title is shown already,
// the summary. Click opens the issue in a browser tab, right-click offers the status changes.
import { openTicket, openTicketMenu, useJira } from "./jira";
import { statusTone, ticketTooltip } from "./lib/jira";
import "./jira.css";

/** Whether the worktree has a ticket chip (the line under the name is shown for it). */
export function useHasTicket(path: string): boolean {
  return useJira((s) => !!s.issue[path]);
}

export function TicketChip({ path, withSummary }: { path: string; withSummary: boolean }) {
  const issue = useJira((s) => s.issue[path]);
  const error = useJira((s) => s.error[path]);
  if (!issue) return null;
  const title = ticketTooltip(issue, error);
  return (
    <>
      <button
        className={`ticket-chip ticket-${statusTone(issue.category)}`}
        title={title}
        onClick={(e) => (e.stopPropagation(), openTicket(path, issue))}
        onContextMenu={(e) => void openTicketMenu(e, path, issue)}
      >
        <span className="ticket-dot" />
        {issue.key}
      </button>
      {withSummary && (
        <span className="ticket-summary" title={title}>
          {issue.summary}
        </span>
      )}
    </>
  );
}
