import { Channel, invoke } from "@tauri-apps/api/core";
import type { NotifyTarget } from "./lib/notifyTarget";
import type { SnapshotMeta } from "./lib/since";

export interface SessionMeta extends SnapshotMeta {
  projectId?: string;
  worktreePath?: string;
  title?: string;
  /** Position among the worktree's terminals (sidebar drag and drop); unset = by creation time, after ranked ones. */
  order?: number;
  /** Hidden from the terminal area but still running and listed in the sidebar. */
  minimized?: boolean;
}

export interface SessionInfo {
  id: number;
  cwd: string;
  pid: number | null;
  created_at: number;
  cols: number;
  rows: number;
  alive: boolean;
  exit_code: number | null;
  foreground: string | null;
  meta: SessionMeta;
}

/**
 * A coding agent in one of our terminals: Claude Code (SessionPulse status files, read in Rust)
 * or Codex CLI and other programs reporting OSC 7501 (parsed from the terminal stream).
 */
export interface AgentStatus {
  /** `claude`, `codex`, or the `app` of another program reporting OSC 7501. */
  agent: "claude" | "codex" | (string & {});
  /** Claude: shell pid of the terminal; 0 for statuses parsed from the terminal stream. */
  shellPid: number;
  sessionId: string;
  title: string;
  state: "idle" | "working" | "waiting" | "done" | "ended";
  /** `waiting`: permission, question, plan, input, auth; `done`: done, error, limit. */
  detail: string;
  tool: string | null;
  /** Unix seconds of the last activity (state change for OSC 7501). */
  activity: number;
  turnStarted: number;
  tasksDone: number;
  tasksTotal: number;
  agents: number;
}

/** A subagent of a Claude Code session (`src-tauri/src/subagents.rs`). */
export interface SubagentInfo {
  agentId: string;
  description: string;
  agentType: string;
  /** Unix milliseconds. */
  started: number;
  lastActivity: number;
  /** `done`: Claude Code marked it finished; `stale`: quiet for a long time without that mark. */
  status: "running" | "done" | "stale";
  /** Worktree of a subagent started with its own worktree. */
  worktreePath?: string;
}

/** One entry of a subagent transcript. */
export type TranscriptEntry =
  | { kind: "prompt" | "text"; text: string; ts: string }
  | { kind: "tool"; id: string; name: string; arg: string; input: string; ts: string }
  | { kind: "result"; id: string; text: string; error: boolean; truncated: boolean; ts: string };

export interface TranscriptChunk {
  entries: TranscriptEntry[];
  offset: number;
  reset: boolean;
  more: boolean;
}

export interface WorktreeDefaults {
  base: string | null;
  hasCommits: boolean;
  folder: string;
}

export interface ReviewScope {
  /** `include`: only matching files need review; `exclude`: everything except them. No patterns = everything. */
  mode: "include" | "exclude";
  /** Template ids, see `lib/review.ts`. */
  templates: string[];
  /** Own patterns, e.g. `src/util/` or `*.csproj`. */
  patterns: string[];
}

export interface Project {
  id: string;
  name: string;
  path: string;
  review: ReviewScope;
  /** Sidebar order of the worktree paths; unknown worktrees go to the end. */
  worktreeOrder?: string[];
  /** Saved commands, run from the command palette in a new terminal. */
  commands?: SavedCommand[];
  /** Why `.shellharbor/project.json` could not be read; defaults apply and the file is not overwritten. */
  settingsWarning?: string;
}

export interface SavedCommand {
  name: string;
  command: string;
}

export interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  noGit: boolean;
}

export interface GitStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  changed: number;
  untracked: number;
  conflicted: number;
}

export interface Branch {
  name: string;
  localName: string;
  remote: boolean;
}

export interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  ignored: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  binary: boolean;
  tooLarge: boolean;
  size: number;
  mtime: number;
}

export interface Change {
  rel: string;
  orig: string | null;
  code: string;
  area: "staged" | "unstaged" | "untracked" | "conflict" | "base";
}

export interface Hit {
  rel: string;
  line: number;
  column: number;
  text: string;
}

/** Worktrees the clean-up offers to remove (see `src-tauri/src/cleanup.rs`). */
export interface Cleanup {
  base: string | null;
  candidates: CleanupCandidate[];
  /** Why merged pull requests on Gitea could not be checked. */
  forgeError: string | null;
}

export interface CleanupCandidate {
  path: string;
  branch: string;
  /** Commit the branch pointed to when checked. */
  tip: string;
  /** Merged through this pull request on Gitea (squash or rebase merges included). */
  pull: { number: number; url: string } | null;
}

/** A configured Gitea host; the token itself never reaches the web view. */
export interface GiteaHost {
  url: string;
  tokenSet: boolean;
}

export interface Integrations {
  gitea: GiteaHost[];
}

/** Pull request of a worktree's branch on its Gitea host (`src-tauri/src/integrations/gitea.rs`). */
export interface PullInfo {
  number: number;
  title: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  url: string;
  review: "approved" | "changesRequested" | "pending";
  /** Submitted reviews. */
  reviews: number;
  /** Comments made in reviews. */
  reviewComments: number;
}

export type CiState = "success" | "pending" | "failure" | "error";

/** Combined commit status of the branch head. */
export interface CiInfo {
  state: CiState;
  url: string | null;
  checks: { name: string; state: CiState }[];
  sha: string;
}

export interface ForgeInfo {
  host: string;
  /** `owner/repo`. */
  repo: string;
  branch: string;
  pr: PullInfo | null;
  ci: CiInfo | null;
}

/** Start values of the "create pull request" dialog (`src-tauri/src/integrations/pulls.rs`). */
export interface PrPrepare {
  host: string;
  repo: string;
  branch: string;
  defaultBase: string;
  base: string;
  /** Commit subjects since the merge base with `base`, oldest first. */
  subjects: string[];
}

export interface CreatedPull {
  number: number;
  url: string;
}

/** A line comment of a review on the worktree's pull request. */
export interface ReviewComment {
  id: number;
  path: string;
  line: number;
  /** On a line of the old file. */
  oldSide: boolean;
  body: string;
  author: string;
  created: string;
  outdated: boolean;
  resolved: boolean;
  url: string;
}

export interface PullComments {
  number: number;
  url: string;
  headSha: string;
  comments: ReviewComment[];
}

export type DaemonEvent =
  | { type: "created" | "updated"; session: SessionInfo }
  | { type: "exited"; id: number; code: number | null }
  | { type: "removed"; id: number };

export const api = {
  claudeStatuses: (shells: number[]) => invoke<AgentStatus[]>("claude_statuses", { shells }),
  claudeSubagents: (sessionId: string) => invoke<SubagentInfo[]>("claude_subagents", { sessionId }),
  claudeSubagentRead: (sessionId: string, agentId: string, offset: number) =>
    invoke<TranscriptChunk>("claude_subagent_read", { sessionId, agentId, offset }),
  listSessions: () => invoke<SessionInfo[]>("list_sessions"),
  createSession: (cwd: string, cols: number, rows: number, meta: SessionMeta) =>
    invoke<SessionInfo>("create_session", { cwd, cols, rows, meta }),
  attachSession: (id: number, onData: (bytes: Uint8Array) => void) => {
    const ch = new Channel<ArrayBuffer | number[]>();
    ch.onmessage = (msg) => onData(msg instanceof ArrayBuffer ? new Uint8Array(msg) : Uint8Array.from(msg));
    return invoke<void>("attach_session", { id, onData: ch });
  },
  detachSession: (id: number) => invoke<void>("detach_session", { id }),
  writeSession: (id: number, data: string, binary = false) => invoke<void>("write_session", { id, data, binary }),
  resizeSession: (id: number, cols: number, rows: number) => invoke<void>("resize_session", { id, cols, rows }),
  killSession: (id: number) => invoke<void>("kill_session", { id }),
  setSessionMeta: (id: number, meta: SessionMeta) => invoke<SessionInfo>("set_session_meta", { id, meta }),

  listProjects: () => invoke<Project[]>("list_projects"),
  addProject: (path: string) => invoke<Project>("add_project", { path }),
  removeProject: (id: string) => invoke<void>("remove_project", { id }),
  reorderProjects: (ids: string[]) => invoke<void>("reorder_projects", { ids }),
  setWorktreeOrder: (id: string, paths: string[]) => invoke<Project>("set_worktree_order", { id, paths }),
  setProjectCommands: (id: string, commands: SavedCommand[]) =>
    invoke<Project>("set_project_commands", { id, commands }),
  commandTrusted: (id: string, command: SavedCommand) => invoke<boolean>("command_trusted", { id, command }),
  trustCommand: (id: string, command: SavedCommand) => invoke<void>("trust_command", { id, command }),
  /** Types a trusted saved command into the session (the backend refuses untrusted ones). */
  runSavedCommand: (id: string, session: number, command: SavedCommand) =>
    invoke<void>("run_saved_command", { id, session, command }),
  setReviewScope: (id: string, scope: ReviewScope) => invoke<Project>("set_review_scope", { id, scope }),
  reviewState: (worktree: string, rels: string[]) =>
    invoke<{ rel: string; reviewed: boolean }[]>("review_state", { worktree, rels }),
  markReviewed: (worktree: string, rels: string[], reviewed: boolean) =>
    invoke<void>("mark_reviewed", { worktree, rels, reviewed }),

  listWorktrees: (path: string) => invoke<Worktree[]>("list_worktrees", { path }),
  worktreeStatus: (path: string) => invoke<GitStatus>("worktree_status", { path }),
  listBranches: (path: string) => invoke<Branch[]>("list_branches", { path }),
  worktreeDefaults: (repo: string) => invoke<WorktreeDefaults>("worktree_defaults", { repo }),
  suggestWorktreePath: (repo: string, branch: string) => invoke<string>("suggest_worktree_path", { repo, branch }),
  addWorktree: (repo: string, path: string, branch: string, newBranch: boolean, base: string | null) =>
    invoke<void>("add_worktree", { repo, path, branch, newBranch, base }),
  removeWorktree: (repo: string, path: string, force: boolean) =>
    invoke<void>("remove_worktree", { repo, path, force }),

  listDir: (path: string) => invoke<Entry[]>("list_dir", { path }),
  readFile: (path: string) => invoke<FileContent>("read_file", { path }),
  writeFile: (path: string, content: string) => invoke<number>("write_file", { path, content }),
  fileMtime: (path: string) => invoke<number | null>("file_mtime", { path }),
  /** Does the file start with the PDF magic bytes `%PDF-`? */
  isPdf: (path: string) => invoke<boolean>("is_pdf", { path }),
  /** Lets previews load a file outside the projects; false if it is not a file. */
  allowPreviewFile: (path: string) => invoke<boolean>("allow_preview_file", { path }),
  /** Lets previews load files below the folder of `path` (relative images in HTML, Markdown). */
  allowPreviewFolder: (path: string) => invoke<boolean>("allow_preview_folder", { path }),
  /** Paths of the files just dropped onto the page (macOS drag pasteboard; empty elsewhere). */
  droppedPaths: () => invoke<string[]>("dropped_paths"),
  /** Posts a notification whose click opens `target` (macOS app bundle); false: use the plugin. */
  notifyNative: (title: string, body: string, target: NotifyTarget) =>
    invoke<boolean>("notify_native", { title, body, target }),
  /** Opens a directory in the file manager; false if `path` is not a directory. */
  openDir: (path: string) => invoke<boolean>("open_dir", { path }),
  /** For each port: does a local server accept connections on it? */
  portsAlive: (ports: number[]) => invoke<boolean[]>("ports_alive", { ports }),
  fileStatus: (path: string) => invoke<Record<string, string>>("file_status", { path }),
  allFiles: (path: string) => invoke<string[]>("all_files", { path }),

  gitChanges: (path: string, base: string | null) =>
    invoke<{ changes: Change[]; mergeBase: string | null }>("git_changes", { path, base }),
  gitShow: (path: string, rev: string, rel: string) => invoke<string | null>("git_show", { path, rev, rel }),
  gitStage: (path: string, rels: string[]) => invoke<void>("git_stage", { path, rels }),
  gitUnstage: (path: string, rels: string[]) => invoke<void>("git_unstage", { path, rels }),
  gitDiscard: (path: string, rels: string[]) => invoke<void>("git_discard", { path, rels }),
  gitCommit: (path: string, message: string) => invoke<string>("git_commit", { path, message }),
  sessionSnapshot: (path: string) => invoke<{ tree: string; at: number }>("session_snapshot", { path }),
  changesSince: (path: string, tree: string) =>
    invoke<{ changes: Change[]; mergeBase: string | null }>("changes_since", { path, tree }),
  mergedWorktrees: (repo: string) => invoke<Cleanup>("merged_worktrees", { repo }),
  /** `tip`: for a branch merged through a pull request, the commit it was checked at (then `-D`). */
  deleteBranch: (repo: string, branch: string, tip: string | null = null) =>
    invoke<void>("delete_branch", { repo, branch, tip }),
  search: (path: string, query: string, regex: boolean, caseSensitive: boolean) =>
    invoke<Hit[]>("search", { path, query, regex, caseSensitive }),
  quitApp: () => invoke<void>("quit_app"),
  /** This page has loaded its sessions: open `shellharbor://open` links that arrived before. */
  deepLinkReady: () => invoke<void>("deep_link_ready"),
  // Several app windows (see windows.ts, src-tauri/src/windows.rs).
  openWindow: (label: string | null) => invoke<string>("open_window", { label }),
  windowState: () =>
    invoke<{ owners: Record<string, string>; windows: string[]; focused: string | null; dirty: string[] } | null>(
      "window_state",
    ),
  claimTabs: (keys: string[]) => invoke<void>("claim_tabs", { keys }),
  takeTab: (key: string) => invoke<void>("take_tab", { key }),
  setDirty: (dirty: boolean) => invoke<void>("set_dirty", { dirty }),
  // Browser tabs as native child webviews (see Web.tsx, src-tauri/src/browser.rs).
  webOpen: (id: string, url: string, rect: WebRect) => invoke<void>("web_open", { id, url, rect }),
  webBounds: (id: string, rect: WebRect) => invoke<void>("web_bounds", { id, rect }),
  webVisible: (id: string, visible: boolean) => invoke<void>("web_visible", { id, visible }),
  webNavigate: (id: string, url: string) => invoke<void>("web_navigate", { id, url }),
  webHistory: (id: string, action: "back" | "forward" | "reload") => invoke<void>("web_history", { id, action }),
  webClose: (id: string) => invoke<void>("web_close", { id }),
  // Opt-in integrations (see src-tauri/src/integrations/).
  integrationsList: () => invoke<Integrations>("integrations_list"),
  giteaSaveHost: (url: string, token: string | null) => invoke<GiteaHost>("gitea_save_host", { url, token }),
  giteaRemoveHost: (url: string) => invoke<void>("gitea_remove_host", { url }),
  /** Login the stored token belongs to. */
  giteaTest: (url: string) => invoke<string>("gitea_test", { url }),
  /** Pull request and CI of the branch; null if the worktree's origin is on no configured host. */
  giteaWorktree: (path: string, branch: string, fresh: boolean) =>
    invoke<ForgeInfo | null>("gitea_worktree", { path, branch, fresh }),
  giteaPrPrepare: (worktree: string, base: string | null) => invoke<PrPrepare>("gitea_pr_prepare", { worktree, base }),
  /** Pushes the branch (`git push -u origin <branch>`) and opens the pull request. */
  createPullRequest: (worktree: string, base: string, title: string, body: string, draft: boolean) =>
    invoke<CreatedPull>("create_pull_request", { worktree, base, title, body, draft }),
  giteaReviewComments: (worktree: string, branch: string) =>
    invoke<PullComments | null>("gitea_review_comments", { worktree, branch }),
};

/** Window coordinates in CSS pixels. */
export interface WebRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The page's viewport height (window.innerHeight), to find where the viewport sits in its view. */
  pageHeight: number;
}

/** Event `web-nav`: a browser tab navigated or changed its title. */
export interface WebNav {
  id: string;
  url: string | null;
  title: string | null;
}

export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
