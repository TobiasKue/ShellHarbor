// Demo data of the Jira Cloud integration for the browser-only mock (devmock.ts): one site
// (example.atlassian.net) with a few DEMO tickets. The demo worktrees' branches carry no key, so
// the mock assigns tickets to them by branch name.

import type { JiraIssue, JiraSite, JiraTransition } from "./lib/jira";

const SITE = "https://example.atlassian.net";
const sites: JiraSite[] = [{ site: SITE, email: "dev@example.com", tokenSet: true, accountId: "acc-dev" }];
const me = { accountId: "acc-dev", displayName: "Dev Example" };

const issue = (
  n: number,
  summary: string,
  status: string,
  category: JiraIssue["category"],
  more: Partial<JiraIssue> = {},
): JiraIssue => ({
  site: SITE,
  key: `DEMO-${n}`,
  url: `${SITE}/browse/DEMO-${n}`,
  summary,
  status,
  category,
  issueType: "Story",
  priority: "Medium",
  assignee: me,
  ...more,
});

const issues: JiraIssue[] = [
  issue(12, "Checkout: validate the address form", "In Progress", "indeterminate", { priority: "High" }),
  issue(15, "Session expires after the laptop slept", "To Do", "new", { issueType: "Bug" }),
  issue(21, "Show delivery dates in the cart", "To Do", "new"),
  issue(23, "Export orders as CSV", "In Review", "indeterminate", { assignee: null }),
  issue(30, "Dark mode for the account page", "To Do", "new", {
    assignee: { accountId: "acc-alex", displayName: "Alex Example" },
    priority: "Low",
  }),
];

const byBranch: Record<string, string> = { "feature/checkout": "DEMO-12", "fix/session-expiry": "DEMO-15" };

const transitions: JiraTransition[] = [
  { id: "11", name: "To Do", to: "To Do", category: "new" },
  { id: "21", name: "Start progress", to: "In Progress", category: "indeterminate" },
  { id: "31", name: "Ready for review", to: "In Review", category: "indeterminate" },
  { id: "41", name: "Done", to: "Done", category: "done" },
];

/** The mock's answer to a `jira_*` command; `undefined` for other commands. */
export function jiraMock(cmd: string, args: Record<string, any>): unknown {
  switch (cmd) {
    case "jira_sites":
      return sites;
    case "jira_save_site": {
      const site = String(args.site).includes(".")
        ? String(args.site).replace(/\/+$/, "")
        : `https://${args.site}.atlassian.net`;
      const s = sites.find((x) => x.site === site) ?? { site, email: "", tokenSet: false, accountId: null };
      if (!sites.includes(s)) sites.push(s);
      if (args.email) s.email = String(args.email);
      if (args.token) s.tokenSet = true;
      return s;
    }
    case "jira_remove_site": {
      const i = sites.findIndex((x) => x.site === args.site);
      if (i >= 0) sites.splice(i, 1);
      return null;
    }
    case "jira_test":
      return me.displayName;
    case "jira_worktree": {
      const key = byBranch[args.branch] ?? /\b([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(args.branch)?.[1]?.toUpperCase();
      return (sites.length && issues.find((x) => x.key === key)) || null;
    }
    case "jira_search": {
      const q = String(args.query).trim().toLowerCase();
      const open = issues.filter((x) => x.category !== "done");
      const found = q
        ? open.filter((x) => x.key.toLowerCase() === q || x.summary.toLowerCase().includes(q))
        : open.filter((x) => x.assignee?.accountId === me.accountId);
      return [...found].sort(
        (a, b) => +(b.assignee?.accountId === me.accountId) - +(a.assignee?.accountId === me.accountId),
      );
    }
    case "jira_transitions": {
      const current = issues.find((x) => x.key === args.key)?.status;
      return transitions.filter((x) => x.to !== current);
    }
    case "jira_transition": {
      const x = issues.find((i) => i.key === args.key);
      const tr = transitions.find((t) => t.id === args.id);
      if (x && tr) Object.assign(x, { status: tr.to, category: tr.category });
      return null;
    }
    case "jira_ticket_file":
      return {
        path: `.shellharbor/ticket-${args.key}.md`,
        key: args.key,
        summary: issues.find((x) => x.key === args.key)?.summary ?? "",
        url: `${SITE}/browse/${args.key}`,
      };
    default:
      return undefined;
  }
}
