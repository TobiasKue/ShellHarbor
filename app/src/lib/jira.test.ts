import { describe, expect, it } from "vitest";
import {
  claudePrompt,
  slugify,
  statusTone,
  ticketBranch,
  ticketTooltip,
  transitionLabel,
  validBranch,
  type JiraIssue,
} from "./jira";
import { setLang } from "../i18n";

const issue: JiraIssue = {
  site: "https://example.atlassian.net",
  key: "DEMO-12",
  url: "https://example.atlassian.net/browse/DEMO-12",
  summary: "Checkout: validate the address form",
  status: "In Progress",
  category: "indeterminate",
  issueType: "Story",
  priority: "High",
  assignee: { accountId: "acc-dev", displayName: "Dev Example" },
};

describe("jira", () => {
  it("colours by status category", () => {
    expect(statusTone("new")).toBe("todo");
    expect(statusTone("indeterminate")).toBe("progress");
    expect(statusTone("done")).toBe("done");
    expect(statusTone("undefined")).toBe("unknown");
  });

  it("slugs summaries", () => {
    expect(slugify("Checkout: validate the address form")).toBe("checkout-validate-the-address-form");
    expect(slugify("Prüfung der Größe – café")).toBe("pruefung-der-groesse-cafe");
    expect(slugify("  ##  ")).toBe("");
    const long = slugify("Allow resetting the password from the login page without e-mail", 30);
    expect(long).toBe("allow-resetting-the-password");
    expect(long.length).toBeLessThanOrEqual(30);
    expect(slugify("abcdefghijklmnopqrstuvwxyz", 10)).toBe("abcdefghij");
  });

  it("proposes a branch per ticket", () => {
    expect(ticketBranch("DEMO-12", issue.summary)).toBe("feature/DEMO-12-checkout-validate-the-address-form");
    expect(ticketBranch("DEMO-3", "???")).toBe("feature/DEMO-3");
    expect(validBranch(ticketBranch("DEMO-12", issue.summary))).toBe(true);
  });

  it("checks branch names like git", () => {
    for (const ok of ["feature/DEMO-1-x", "fix/a.b", "main"]) expect(validBranch(ok), ok).toBe(true);
    for (const bad of ["", "a b", "a..b", "a/", "/a", "a.lock", "-a", "a/.b", "a~1", "a:b", "a@{1}", "a//b", "a."])
      expect(validBranch(bad), bad).toBe(false);
  });

  it("writes the prompt and menu labels", () => {
    expect(claudePrompt("DEMO-12", "Fix it", ".shellharbor/ticket-DEMO-12.md")).toBe(
      "Work on the Jira issue DEMO-12: Fix it. The ticket (description and details) is in .shellharbor/ticket-DEMO-12.md; do not commit that file.",
    );
    expect(claudePrompt("DEMO-12", "Fix it", null)).toBe("Work on the Jira issue DEMO-12: Fix it.");
    expect(transitionLabel({ id: "1", name: "Ready for review", to: "In Review", category: "indeterminate" })).toBe(
      "In Review (Ready for review)",
    );
    expect(transitionLabel({ id: "2", name: "done", to: "Done", category: "done" })).toBe("Done");
  });

  it("builds the tooltip", () => {
    setLang("en");
    expect(ticketTooltip(issue)).toBe(
      "DEMO-12: Checkout: validate the address form\nStatus: In Progress\nType: Story\nPriority: High\nAssignee: Dev Example\n\nClick: open in a browser tab · right-click: change the status",
    );
    expect(ticketTooltip({ ...issue, assignee: null, priority: null }, "timed out")).toContain(
      "Assignee: unassigned\n\nClick",
    );
    expect(ticketTooltip(issue, "timed out")).toMatch(/Jira: timed out$/);
  });
});
