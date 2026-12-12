// Demo data of the ticket automation for the browser-only mock (devmock.ts): the first project has
// an enabled recipe with two ready tickets, one run waiting for answers and one ready for review.

import type { AppSettings, Overview, ProjectAutomation, Recipe, Run } from "./lib/automation";

const SITE = "https://example.atlassian.net";

const PROMPT = `You are working on the Jira ticket {key}: {summary} ({url}).

Read the ticket in {ticketFile}. … (built-in prompt, shortened in the demo)`;

/** The mock's answers to `automation_*` commands; paths of the demo project and its worktrees. */
export function automationMock(paths: { root: string; checkout: string; session: string; orders: string }) {
  const recipe: Recipe = {
    enabled: true,
    site: "",
    jql: "",
    label: "readyforai",
    labelSetBy: "self",
    labelAccounts: [],
    startMode: "click",
    agent: "claude",
    prompt: "",
    branch: "feature/{key}-{slug}",
    worktreeCommand: "",
    questionsFile: ".shellharbor/questions-{key}.md",
    answerLabels: { developer: "", requester: "" },
    questionRoute: "jiraComment",
    transitions: { start: "In Progress", question: "", review: "In Review" },
    maxParallel: 3,
    timeLimitMinutes: 120,
    endAction: "offerPr",
  };
  let settings: AppSettings = { defaultPrompt: "", answerLabels: { developer: "", requester: "" } };
  const now = Math.floor(Date.now() / 1000);
  const run = (key: string, summary: string, worktree: string, more: Partial<Run>): Run => ({
    project: paths.root,
    site: SITE,
    key,
    summary,
    url: `${SITE}/browse/${key}`,
    branch: `feature/${key}`,
    base: "main",
    worktree,
    ticketFile: `.shellharbor/ticket-${key}.md`,
    questionsFile: `.shellharbor/questions-${key}.md`,
    agent: "claude",
    session: null,
    state: "running",
    startedAt: now - 25 * 60,
    questionsSeen: null,
    ownComments: [],
    lastComment: 0,
    timeNoted: false,
    ahead: 0,
    warning: null,
    ...more,
  });
  const runs: Run[] = [
    run("DEMO-15", "Session expires after the laptop slept", paths.session, { state: "question" }),
    run("DEMO-23", "Export orders as CSV", paths.orders, { state: "done", ahead: 3, startedAt: now - 95 * 60 }),
  ];
  const ready = [
    { key: "DEMO-31", summary: "Add a “copy link” button to orders" },
    { key: "DEMO-32", summary: "Show the VAT rate on invoices" },
  ].map((x) => ({
    ...x,
    site: SITE,
    url: `${SITE}/browse/${x.key}`,
    status: "To Do",
    labeledBy: "Dev Example",
    held: null,
  }));
  const project = (): ProjectAutomation => ({
    project: paths.root,
    enabled: recipe.enabled,
    startMode: recipe.startMode,
    maxParallel: recipe.maxParallel,
    timeLimitMinutes: recipe.timeLimitMinutes,
    endAction: recipe.endAction,
    trusted: true,
    recipeError: null,
    ready: recipe.enabled ? ready.filter((t) => !runs.some((r) => r.key === t.key)) : [],
    skipped: [{ key: "DEMO-40", reason: "the label was added by someone else" }],
    pollError: null,
    polledAt: now,
  });
  const view = () => ({
    recipe,
    configured: true,
    error: null,
    jql: `labels = "${recipe.label}" AND statusCategory != Done ORDER BY created ASC`,
    defaultPrompt: settings.defaultPrompt || PROMPT,
    hash: "demo",
    trusted: true,
  });

  return (cmd: string, args: Record<string, any>): unknown => {
    switch (cmd) {
      case "automation_settings":
      case "automation_save_settings":
        if (args.settings) settings = args.settings;
        return {
          settings,
          builtinPrompt: PROMPT,
          builtinLabels: { developer: "Answer from developer", requester: "Answer from requester" },
        };
      case "automation_recipe":
      case "automation_trust":
        return view();
      case "automation_save_recipe":
        if (args.recipe) Object.assign(recipe, args.recipe);
        else recipe.enabled = false;
        return view();
      case "automation_overview":
        return { projects: [project()], runs } satisfies Overview;
      case "automation_poll":
        return project();
      case "automation_start": {
        const t = ready.find((x) => x.key === args.key);
        const r = run(args.key, t?.summary ?? "", paths.checkout, { startedAt: now });
        runs.push(r);
        return { run: r, prompt: `Work on ${args.key}.` };
      }
      case "automation_attach":
      case "automation_delivered":
      case "automation_finish":
      case "automation_check": {
        const r = runs.find((x) => x.key === args.key)!;
        if (args.session !== undefined) r.session = args.session;
        return cmd === "automation_check" ? { run: r, posted: false, answers: [], timeLimit: false } : r;
      }
      case "automation_dismiss": {
        const i = runs.findIndex((x) => x.key === args.key);
        if (i >= 0) runs.splice(i, 1);
        return null;
      }
      default:
        return undefined;
    }
  };
}
