// Browser-only mock of the Tauri backend, for looking at the UI without the app
// (`npm run dev:web`, then open http://localhost:1420). Never used inside Tauri.

import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Change, CiInfo, CiState, Entry, ForgeInfo, PullInfo, ReviewComment, SessionInfo } from "./api";
import { automationMock } from "./devmockAutomation";
import { jiraMock } from "./devmockJira";

const ROOT = "/Users/dev/projects/acme-web";
const WT2 = "/Users/dev/projects/acme-web.worktrees/feature-checkout";
const WT3 = "/Users/dev/projects/acme-web.worktrees/fix-session-expiry";
const WT4 = "/Users/dev/projects/acme-web.worktrees/order-history";
const API = "/Users/dev/projects/acme-api";

/** src/auth.ts around the given body of `login` (conflicted in the demo). */
function authFile(body: string): string {
  return [
    "export interface Session {",
    "  ok: boolean;",
    "  token: string;",
    "  ttl: number;",
    "}",
    "",
    "export async function login(user: string): Promise<Session> {",
    '  const res = await fetch("/api/login", { method: "POST", body: user });',
    body,
    "}",
    "",
    "export async function refresh(session: Session) {",
    '  await fetch("/api/refresh", { headers: { Authorization: `Bearer ${session.token}` } });',
    "}",
    "",
  ].join("\n");
}

const files: Record<string, string> = {
  "README.md": [
    "# Acme Web",
    "",
    "A sample project with a [guide](docs/index.html) and [data](docs/data.json).",
    "",
    "## Tasks",
    "",
    "- [x] Login",
    "- [ ] Validate the form",
    "",
    "| Module | Status |",
    "| ----- | ------ |",
    "| auth  | done   |",
    "| ui    | open   |",
    "",
    "```ts",
    "export const greet = (name: string) => `Hello ${name}`;",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Login] --> B{Valid?}",
    "  B -- yes --> C[Dashboard]",
    "  B -- no --> A",
    "```",
    "",
    "![Logo](assets/logo.svg) ![Screenshot](assets/screenshot.png)",
    "",
  ].join("\n"),
  "docs/data.json":
    '{"name":"acme-web","features":["login","dashboard"],"limits":{"users":250,"ratio":0.75,"beta":true,"owner":null}}\n',
  "docs/broken.json": '{\n  "name": "acme-web",\n  "version": 1,\n}\n',
  "docs/config.xml":
    '<?xml version="1.0" encoding="UTF-8"?><config><server host="localhost" port="8080"/><users><user id="1">admin</user><user id="2">guest</user></users></config>\n',
  "docs/index.html":
    '<!doctype html><html><head><style>body{font-family:sans-serif;padding:2em}h1{color:#2563eb}</style></head><body><h1>Guide</h1><p>A static HTML page.</p><img src="../assets/logo.svg" width="64"></body></html>\n',
  "docs/manual.pdf": "",
  "assets/logo.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">\n  <circle cx="60" cy="60" r="50" fill="#7cc4ff"/>\n  <path d="M35 65 L55 85 L88 40" stroke="#0f1318" stroke-width="10" fill="none" stroke-linecap="round"/>\n</svg>\n',
  "assets/screenshot.png": "",
  "package.json": '{\n  "name": "acme-web",\n  "version": "1.0.0"\n}\n',
  "src/main.ts": [
    'import { login, refresh } from "./auth";',
    'import { fmt } from "./util/format";',
    "",
    "const TIMEOUT_MS = 15 * 60_000;",
    "",
    "export async function start(user: string) {",
    "  const session = await login(user);",
    "  if (!session.ok) {",
    '    return redirect("/login?expired=1");',
    "  }",
    "  setInterval(() => refresh(session), TIMEOUT_MS / 2);",
    "  console.log(`Signed in as ${user} (${fmt(session.ttl / 60)} min)`);",
    "  return session;",
    "}",
    "",
    "function redirect(to: string) {",
    "  window.location.assign(to);",
    "}",
    "",
  ].join("\n"),
  "src/auth.ts": authFile(
    [
      "<<<<<<< HEAD",
      "  if (!res.ok) throw new Error(`Login failed: ${res.status}`);",
      "  return res.json();",
      "=======",
      '  if (!res.ok) return { ok: false, token: "", ttl: 0 };',
      "  const data = await res.json();",
      "  return { ok: true, token: data.token, ttl: data.ttl ?? 900 };",
      ">>>>>>> feature/checkout",
    ].join("\n"),
  ),
  "src/util/format.ts": "export const fmt = (n: number) => n.toFixed(2);\n",
};

function listDir(dir: string): Entry[] {
  const root = dir.startsWith(WT2) ? WT2 : ROOT;
  const rel = dir === root ? "" : dir.slice(root.length + 1) + "/";
  const names = new Map<string, boolean>();
  for (const f of Object.keys(files)) {
    if (!f.startsWith(rel)) continue;
    const rest = f.slice(rel.length);
    const [head, ...more] = rest.split("/");
    names.set(head, more.length > 0);
  }
  if (!rel) names.set("node_modules", true);
  return [...names.entries()]
    .map(([name, isDir]) => ({
      name,
      path: `${dir}/${name}`,
      isDir,
      isSymlink: false,
      ignored: name === "node_modules",
    }))
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}

const sessions: SessionInfo[] = [
  mk(1, ROOT, "zsh", "Tests"),
  mk(2, ROOT, "claude", ""),
  mk(3, WT2, "npm", "Dev server"),
  mk(4, WT2, "codex", ""),
  mk(5, WT3, "claude", ""),
];

const claude = (shellPid: number, title: string, state: string, detail: string, tool: string | null, tasks = 0) => ({
  agent: "claude",
  shellPid,
  sessionId: `c${shellPid}`,
  title,
  state,
  detail,
  tool,
  activity: 0,
  turnStarted: 0,
  tasksDone: tasks ? 2 : 0,
  tasksTotal: tasks,
  agents: 0,
});

function mk(id: number, wt: string, fg: string, title: string): SessionInfo {
  return {
    id,
    cwd: wt,
    pid: 1000 + id,
    created_at: Date.now() - (10 - id) * 60000,
    cols: 120,
    rows: 32,
    alive: true,
    exit_code: null,
    foreground: fg,
    meta: { worktreePath: wt, projectId: "p1", title },
  };
}

type Ch = { onmessage: (m: ArrayBuffer) => void };
const channels = new Map<number, Ch>();
const enc = new TextEncoder();
const send = (id: number, s: string) => channels.get(id)?.onmessage(enc.encode(s).buffer as ArrayBuffer);
const prompt = (id: number) => send(id, "\r\n\x1b[32m➜\x1b[0m \x1b[36macme-web\x1b[0m ");

const changes: Change[] = [
  { rel: "src/auth.ts", orig: null, code: "U", area: "conflict" },
  { rel: "src/main.ts", orig: null, code: "M", area: "unstaged" },
  { rel: "package.json", orig: null, code: "M", area: "staged" },
  { rel: "src/util/format.ts", orig: null, code: "?", area: "untracked" },
];

const head: Record<string, string> = {
  "src/main.ts": [
    'import { login } from "./auth";',
    "",
    "const TIMEOUT_MS = 5 * 60_000;",
    "",
    "export async function start(user: string) {",
    "  const session = await login(user);",
    "  if (!session.ok) {",
    '    return redirect("/login");',
    "  }",
    "  console.log(`Signed in as ${user}`);",
    "  return session;",
    "}",
    "",
    "function redirect(to: string) {",
    "  window.location.href = to;",
    "}",
    "",
  ].join("\n"),
  "package.json": '{\n  "name": "acme-web",\n  "version": "0.9.0"\n}\n',
};

const project = {
  id: "p1",
  name: "acme-web",
  path: ROOT,
  review: { mode: "include", templates: ["node"], patterns: ["src/auth.ts"] },
};
const apiProject = {
  id: "p2",
  name: "acme-api",
  path: API,
  review: { mode: "include", templates: [], patterns: [] },
};

const wt = (path: string, branch: string, isMain = false) => ({
  path,
  head: path.length.toString(16).padEnd(7, "a"),
  branch,
  isMain,
  bare: false,
  locked: false,
  prunable: false,
  noGit: false,
});

const status: Record<string, object> = {
  [ROOT]: { branch: "main", upstream: "origin/main", ahead: 2, behind: 0, changed: 2, untracked: 1, conflicted: 1 },
  [WT2]: { branch: "feature/checkout", upstream: null, ahead: 3, behind: 0, changed: 4, untracked: 0, conflicted: 0 },
  [WT3]: { branch: "fix/session-expiry", upstream: null, ahead: 1, behind: 0, changed: 1, untracked: 0, conflicted: 0 },
};

const reviewed = new Set<string>(["package.json"]);

// Gitea integration: one configured host with pull requests and CI for the acme-web worktrees.
const GITEA = "https://git.example.com";
const giteaHosts = [{ url: GITEA, tokenSet: true }];
const pull = (number: number, title: string, more: Partial<PullInfo>): PullInfo => ({
  number,
  title,
  state: "open",
  draft: false,
  url: `${GITEA}/acme/web/pulls/${number}`,
  review: "pending",
  reviews: 0,
  reviewComments: 0,
  ...more,
});
const ci = (state: CiState, checks: [string, CiState][]): CiInfo => ({
  state,
  url: `${GITEA}/acme/web/actions/runs/42`,
  checks: checks.map(([name, s]) => ({ name, state: s })),
  sha: "3f2a9c1d0e",
});
const forge: Record<string, ForgeInfo> = {
  [ROOT]: {
    host: GITEA,
    repo: "acme/web",
    branch: "main",
    pr: null,
    ci: ci("success", [
      ["ci/build", "success"],
      ["ci/test", "success"],
    ]),
  },
  [WT2]: {
    host: GITEA,
    repo: "acme/web",
    branch: "feature/checkout",
    pr: pull(12, "Checkout: validate the address form", { review: "approved", reviews: 2, reviewComments: 3 }),
    ci: ci("pending", [
      ["ci/build", "success"],
      ["ci/test", "pending"],
    ]),
  },
  [WT3]: {
    host: GITEA,
    repo: "acme/web",
    branch: "fix/session-expiry",
    pr: pull(15, "Fix session expiry after sleep", { review: "changesRequested", reviews: 1, reviewComments: 4 }),
    ci: ci("failure", [
      ["ci/build", "success"],
      ["ci/test", "failure"],
    ]),
  },
  // Pushed, but no pull request yet: the sidebar offers one.
  [WT4]: { host: GITEA, repo: "acme/web", branch: "feature/order-history", pr: null, ci: null },
};

const reviewComment = (
  id: number,
  path: string,
  line: number,
  author: string,
  body: string,
  more: Partial<ReviewComment> = {},
): ReviewComment => ({
  id,
  path,
  line,
  oldSide: false,
  body,
  author,
  created: `2026-12-09T08:${String(id).padStart(2, "0")}:00Z`,
  outdated: false,
  resolved: false,
  url: `${GITEA}/acme/web/pulls/15/files#issuecomment-${id}`,
  ...more,
});
const reviewComments: ReviewComment[] = [
  reviewComment(1, "README.md", 3, "bob", "Mention the new session timeout in the setup section.", { resolved: true }),
  reviewComment(2, "src/auth.ts", 4, "bob", "Throwing here loses the response body; include it in the error."),
  reviewComment(3, "src/auth.ts", 4, "carol", "Agreed, and log the status code."),
  reviewComment(4, "src/main.ts", 2, "carol", "Refresh the session before it expires, not after.", {
    outdated: true,
  }),
  reviewComment(5, "src/main.ts", 9, "carol", "This timer is never cleared."),
];

export function installDevMock() {
  const automation = automationMock({ root: ROOT, checkout: WT2, session: WT3, orders: WT4 });
  // Web.tsx falls back to iframes (no native webviews in a plain browser).
  (window as { __HARBOR_MOCK__?: boolean }).__HARBOR_MOCK__ = true;
  mockWindows("main");
  mockIPC(
    (cmd, a) => {
      const args = (a ?? {}) as Record<string, any>;
      if (cmd.startsWith("jira_")) return jiraMock(cmd, args) ?? null;
      if (cmd.startsWith("automation_")) return automation(cmd, args) ?? null;
      switch (cmd) {
        case "list_projects":
          return [project, apiProject];
        case "list_worktrees":
          return args.path === API
            ? [wt(API, "main", true)]
            : [
                wt(ROOT, "main", true),
                wt(WT2, "feature/checkout"),
                wt(WT3, "fix/session-expiry"),
                wt(WT4, "feature/order-history"),
              ];
        case "worktree_status":
          return (
            status[args.path] ?? {
              branch: "main",
              upstream: "origin/main",
              ahead: 0,
              behind: 0,
              changed: 0,
              untracked: 0,
              conflicted: 0,
            }
          );
        case "claude_statuses":
          return [
            claude(1002, "Fix login", "working", "tool", "Bash", 5),
            claude(1005, "Refresh", "waiting", "permission", "Edit"),
          ].filter((c) => (args.shells as number[]).includes(c.shellPid));
        case "claude_subagents":
          return args.sessionId === "c1002"
            ? [
                {
                  agentId: "a1",
                  description: "Find the root cause",
                  agentType: "Explore",
                  started: Date.now() - 95_000,
                  lastActivity: Date.now() - 2_000,
                  status: "running",
                },
                {
                  agentId: "a2",
                  description: "Expiry tests",
                  agentType: "general-purpose",
                  started: Date.now() - 400_000,
                  lastActivity: Date.now() - 120_000,
                  status: "done",
                },
                {
                  agentId: "a3",
                  description: "Order history API",
                  agentType: "general-purpose",
                  started: Date.now() - 200_000,
                  lastActivity: Date.now() - 4_000,
                  status: "running",
                  worktreePath: WT4,
                },
              ]
            : [];
        case "claude_subagent_read":
          return args.offset
            ? { entries: [], offset: 1, reset: false, more: false }
            : {
                entries: [
                  {
                    kind: "prompt",
                    text: "Find out why the login fails after the session expires.",
                    ts: "",
                  },
                  { kind: "text", text: "I will look at the form first.", ts: "" },
                  {
                    kind: "tool",
                    id: "t1",
                    name: "Read",
                    arg: "src/login/LoginForm.tsx",
                    input: '{\n  "file_path": "src/login/LoginForm.tsx"\n}',
                    ts: "",
                  },
                  {
                    kind: "result",
                    id: "t1",
                    text: "export function LoginForm() { … }",
                    error: false,
                    truncated: false,
                    ts: "",
                  },
                  { kind: "tool", id: "t2", name: "Bash", arg: "npm test -- login", input: "{}", ts: "" },
                  { kind: "text", text: "**Cause:** the token is not saved after `refresh()`.", ts: "" },
                ],
                offset: 1,
                reset: false,
                more: false,
              };
        case "ports_alive":
          return (args.ports as number[]).map(() => true);
        case "list_sessions":
          return sessions;
        case "create_session": {
          const x = mk(sessions.length + 1, args.cwd, "zsh", "");
          sessions.push(x);
          return x;
        }
        case "attach_session": {
          const id = args.id as number;
          channels.set(id, args.onData);
          setTimeout(() => {
            send(id, `\x1b[2mLast login: today\x1b[0m`);
            if (id === 1)
              send(
                id,
                "\r\n\x1b[32m➜\x1b[0m \x1b[36macme-web\x1b[0m npm test\r\n\r\n" +
                  " \x1b[32m✓\x1b[0m src/auth.test.ts \x1b[2m(4 tests)\x1b[0m\r\n" +
                  " \x1b[32m✓\x1b[0m src/util/format.test.ts \x1b[2m(2 tests)\x1b[0m\r\n" +
                  " \x1b[31m✗\x1b[0m src/main.test.ts \x1b[2m(1 failed)\x1b[0m\r\n\r\n" +
                  "   \x1b[31mAssertionError\x1b[0m: expected 401 to be 200\r\n" +
                  "    ❯ src/main.test.ts:7:24\r\n\r\n" +
                  " Tests  \x1b[31m1 failed\x1b[0m | \x1b[32m6 passed\x1b[0m (7)",
              );
            if (id === 3)
              send(
                id,
                "\r\n> vite\r\n\r\n  \x1b[32mVITE v8.4.2\x1b[0m  ready in 312 ms\r\n  ➜  Local: http://localhost:5173/",
              );
            if (id === 2)
              send(
                id,
                "\r\n\x1b[38;5;209m✻\x1b[0m Welcome to \x1b[1mClaude Code\x1b[0m\r\n\r\n" +
                  "\x1b[2m>\x1b[0m Expired sessions log users out.\r\n  Fix the login redirect.\r\n\r\n" +
                  "\x1b[38;5;209m●\x1b[0m Starting 2 subagents for this.\r\n\r\n" +
                  "\x1b[38;5;209m●\x1b[0m \x1b[1mBash\x1b[0m(npm test -- auth)\r\n" +
                  "  ⎿  \x1b[2mRunning…\x1b[0m\r\n\r\n" +
                  "\x1b[38;5;209m✢\x1b[0m \x1b[38;5;209mFixing login…\x1b[0m \x1b[2m(2/5 tasks)\x1b[0m",
              );
            if (id === 4)
              send(
                id,
                "\r\n\x1b[1m>_ Codex\x1b[0m \x1b[2m(research preview)\x1b[0m\r\n\r\n" +
                  "\x1b[36muser\x1b[0m\r\nAdd address validation to the checkout form.\r\n\r\n" +
                  "\x1b[35mcodex\x1b[0m\r\nUpdating src/checkout/AddressForm.tsx …" +
                  `\x1b]7501;state=working:app=codex:title=${btoa("Checkout form")}\x07`,
              );
            if (id !== 2 && id !== 4) prompt(id);
          }, 50);
          return null;
        }
        case "write_session": {
          const d = args.data as string;
          if (d === "\r") {
            send(args.id, "\r\n(Demo – not a real terminal)");
            prompt(args.id);
          } else if (d === "\x7f") send(args.id, "\b \b");
          else send(args.id, d);
          return null;
        }
        case "kill_session": {
          const i = sessions.findIndex((s) => s.id === args.id);
          if (i >= 0) sessions.splice(i, 1);
          return null;
        }
        case "set_session_meta": {
          const s = sessions.find((x) => x.id === args.id)!;
          s.meta = args.meta;
          return s;
        }
        case "reorder_projects":
          return null;
        case "set_worktree_order":
          (project as { worktreeOrder?: string[] }).worktreeOrder = args.paths;
          return project;
        case "command_trusted":
          return true;
        case "trust_command":
          return null;
        case "run_saved_command":
          return null;
        case "set_project_commands":
          (project as { commands?: unknown[] }).commands = args.commands;
          return project;
        case "set_review_scope":
          project.review = args.scope;
          return project;
        case "review_state":
          return (args.rels as string[]).map((rel) => ({ rel, reviewed: reviewed.has(rel) }));
        case "mark_reviewed":
          for (const r of args.rels as string[]) {
            if (args.reviewed) reviewed.add(r);
            else reviewed.delete(r);
          }
          return null;
        case "worktree_defaults":
          return { base: "main", hasCommits: true, folder: "/Users/dev/projects/acme-web.worktrees" };
        case "list_dir":
          return listDir(args.path);
        case "read_file": {
          const root = args.path.startsWith(WT2) ? WT2 : ROOT;
          const rel = args.path.slice(root.length + 1);
          return { path: args.path, content: files[rel] ?? "", binary: false, tooLarge: false, size: 100, mtime: 1 };
        }
        case "file_mtime":
          return 1;
        case "write_file":
          return 1;
        case "file_status":
          return args.path === ROOT ? Object.fromEntries(changes.map((c) => [`${ROOT}/${c.rel}`, c.code])) : {};
        case "all_files":
          return Object.keys(files);
        case "git_changes":
          return { changes: args.path === ROOT ? changes : [], mergeBase: null };
        case "session_snapshot":
          return { tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", at: Date.now() };
        case "changes_since":
          return { changes: args.path === ROOT ? changes.slice(0, 2) : [], mergeBase: args.tree };
        case "merged_worktrees":
          return {
            base: "main",
            forgeError: null,
            candidates: [
              { path: WT2, branch: "feature/checkout", tip: "3f2a9c1d0e", pull: null },
              {
                path: "/Users/dev/projects/acme-web.worktrees/fix-typo",
                branch: "fix/typo",
                tip: "9b8c7d6e5f",
                pull: { number: 9, url: `${GITEA}/acme/web/pulls/9` },
              },
            ],
          };
        case "delete_branch":
          return null;
        case "git_show": {
          if (args.rev === ":1") return authFile("  return res.json();");
          if (args.rev === ":2")
            return authFile("  if (!res.ok) throw new Error(`Login failed: ${res.status}`);\n  return res.json();");
          if (args.rev === ":3")
            return authFile(
              '  if (!res.ok) return { ok: false, token: "", ttl: 0 };\n  const data = await res.json();\n  return { ok: true, token: data.token, ttl: data.ttl ?? 900 };',
            );
          return head[args.rel] ?? files[args.rel] ?? null;
        }
        case "list_branches":
          return [
            { name: "main", localName: "main", remote: false },
            { name: "feature/checkout", localName: "feature/checkout", remote: false },
            { name: "origin/release", localName: "release", remote: true },
          ];
        case "suggest_worktree_path":
          return `/Users/dev/projects/acme-web.worktrees/${String(args.branch).replace(/\//g, "-")}`;
        case "integrations_list":
          return { gitea: giteaHosts };
        case "gitea_save_host": {
          const url = String(args.url).replace(/\/+$/, "");
          const h = giteaHosts.find((x) => x.url === url) ?? { url, tokenSet: false };
          if (!giteaHosts.includes(h)) giteaHosts.push(h);
          if (args.token) h.tokenSet = true;
          return h;
        }
        case "gitea_remove_host": {
          const i = giteaHosts.findIndex((x) => x.url === args.url);
          if (i >= 0) giteaHosts.splice(i, 1);
          return null;
        }
        case "gitea_test":
          return "demo";
        case "gitea_worktree":
          return giteaHosts.length ? (forge[args.path] ?? null) : null;
        case "gitea_pr_prepare": {
          const branch = forge[args.worktree]?.branch ?? "feature/order-history";
          return {
            host: GITEA,
            repo: "acme/web",
            branch,
            defaultBase: "main",
            base: args.base ?? "main",
            subjects: args.base === "develop" ? [] : ["Add the order history page", "Paginate the order list"],
          };
        }
        case "create_pull_request": {
          const info = forge[args.worktree];
          if (!info) throw "The worktree's origin is not on a configured Gitea host";
          const title = args.draft ? `WIP: ${args.title}` : String(args.title);
          return new Promise((resolve) =>
            setTimeout(() => {
              info.pr = pull(16, title, { draft: !!args.draft });
              resolve({ number: 16, url: info.pr.url });
            }, 800),
          );
        }
        case "gitea_review_comments": {
          const info = forge[args.worktree];
          if (!info?.pr) return null;
          return {
            number: info.pr.number,
            url: info.pr.url,
            headSha: "3f2a9c1d0e",
            comments: args.worktree === WT3 ? reviewComments : [],
          };
        }
        case "plugin:dialog|ask":
        case "plugin:dialog|confirm":
          return true;
        case "plugin:opener|open_url":
          window.open(String(args.url), "_blank");
          return null;
        case "plugin:notification|is_permission_granted":
          return false;
        case "plugin:notification|request_permission":
          return "denied";
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
}
