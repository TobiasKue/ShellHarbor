# Architecture

```
┌──────────────── ShellHarbor.app ────────────────┐        ┌──────── harbor-daemon ────────┐
│ WebView (React, xterm.js, Monaco)                        │        │ one PTY + child per       │
│   │ invoke / events / binary channels                    │        │ session, 4 MiB scrollback │
│ Rust core (Tauri)                                        │ socket │ ring buffer, attached     │
│   daemon.rs  ── client ──────────────────────────────────┼─/pipe──▶ clients, exit tracking    │
│   git.rs / files.rs  ── `git` CLI, file system           │        └───────────────────────────┘
│   projects.rs / reviews.rs ── JSON in the state folder   │
└──────────────────────────────────────────────────────────┘
```

| Part | Path | Job |
|---|---|---|
| Protocol | `crates/harbor-protocol` | Frame format, messages, state folder paths |
| Daemon | `crates/harbor-daemon` | Owns terminals; survives the app |
| App core | `app/src-tauri` | Tauri commands: daemon client, git, files, projects, reviews, integrations |
| UI | `app/src` | React; `store.ts` (projects, sessions), `files.ts` (tree, changes, viewer, review) |

## Why a daemon

Terminals must outlive the window: an agent keeps working while the app restarts after an update or
a crash. `harbor-daemon` runs in its own session (`setsid`), ignores `SIGHUP`, takes an exclusive
`flock` on `daemon.lock` so there is only one per state folder, and listens on `daemon.sock`
(mode 0600 in a 0700 folder). The app starts it from its own `Contents/MacOS` folder (Linux: next to
the app binary; from an AppImage, a copy in `bin/` of the state folder) when it cannot connect. `harbor-daemon stop` ends it together with all terminals.

On Windows the same roles are filled differently (all behind `harbor_protocol::transport` and
`#[cfg(windows)]`; the Unix code paths are unchanged):

* **Transport:** a named pipe `\\.\pipe\shellharbor-<user>` (plus a hash of `HARBOR_STATE_DIR`
  if set) instead of the socket. It is created with a protected DACL that grants access to the
  current user's SID and SYSTEM only (the default pipe DACL would give *Everyone* read access) and
  rejects remote clients; `first_pipe_instance` keeps a second daemon from serving it.
* **Detached start:** `CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP`, plus
  `CREATE_BREAKAWAY_FROM_JOB` where the job of the app allows it (retried without when refused), so
  closing the app or the terminal that started it does not end the daemon.
* **Single instance:** `daemon.lock` in the state folder via `File::try_lock` (`LockFileEx`).
* **Stop:** no signals; `harbor-daemon stop` (pipe `shutdown`, waits until the daemon has exited).
  Run in a console, Ctrl+C, Ctrl+Break and closing the console stop it as SIGTERM does on Unix.
  The NSIS installer and uninstaller call `harbor-daemon stop` first, since Windows cannot replace
  a running executable.
* **PTY:** ConPTY through `portable-pty`. ConPTY keeps the output pipe open after the shell
  exits, so a waiter thread closes the pseudoconsole when the child ends; the reader then drains
  the remaining output and reports the exit.
* **Foreground program:** no terminal process group; a Toolhelp32 snapshot gives the deepest
  descendant of the shell (console helpers skipped), named without `.exe`.

## Protocol

Each frame is `[u32 big-endian length][u8 kind][payload]`.

* kind 0: JSON. Client → daemon `{"req": n, "type": …}`, daemon → client `{"req": n, "type": …}`
  as answer or without `req` as a broadcast to all clients (`created`, `updated`, `exited`,
  `removed`).
* kind 1: terminal bytes `[u64 big-endian session id][bytes]`: input towards the daemon, output
  towards the client.

`attach` first sends the scrollback, then live output; both happen under one lock, so no byte is
lost or repeated. If older output was dropped, the replay starts after the next newline so it does
not begin inside an escape sequence. `PROTOCOL_VERSION` is checked in `hello`.

The replay also carries the terminal sizes the output was written for, as a private OSC 7502
(`size;<cols>;<rows>` where the size changed, `replayed` at the end; never in live output). The
app applies them while replaying and only then fits the terminal to its view, so full-screen
programs do not turn into a mix of old screens at another width. Clients that do not know the
sequence ignore it, so the protocol version stays the same.

Sessions carry a free-form `meta` object owned by the app (`projectId`, `worktreePath`, `title`), so
the daemon stays the single source of truth for which terminals exist and where they belong.

## State on disk

macOS `~/Library/Application Support/ShellHarbor/`, Linux `$XDG_STATE_HOME/shellharbor/` (default
`~/.local/state/shellharbor/`), Windows `%LOCALAPPDATA%\ShellHarbor\`, or `$HARBOR_STATE_DIR`. On Linux the XDG *state* home is used rather
than the data home: everything here is local runtime state (socket, log, open projects), not
documents to keep or sync.

| File | Content |
|---|---|
| `daemon.sock` (not on Windows), `daemon.lock`, `daemon.log` | Daemon |
| `projects.json` | Open projects: id, name, path, worktree order |
| `projects.json.bak-<date>`, `reviews.json.bak-<date>` | Backups from moving settings into the repositories (see below) |
| `integrations.json` | Configured Gitea hosts (base URLs) and Jira Cloud sites (site URL, account e-mail, account id). Tokens are in the OS credential store, not here |
| `automation.json` | Ticket automation: app default start prompt and question headings; the runs (project and worktree path, issue key and summary, branch, terminal id, state, ids of comments posted or passed on); held tickets (project, key, dismissed/finished/failed, time, failures) |
| `trust.json` | Trusted repository settings: project path → `automation:<sha256>` / `command:<sha256>` (see below) |

UI layout (selection, tabs, panel sizes, open files) lives in the web view's `localStorage`.

## Files in the repository (`.shellharbor/`)

Settings that belong to a project live in the repository, like `.vs/` or `.idea/`, and are meant to
be committed. ShellHarbor writes no `.gitignore` or `.git/info/exclude` entry; whether the folder is
committed or ignored is the user's choice. Code: `app/src-tauri/src/repo_settings.rs`.

| File | Where | Content |
|---|---|---|
| `project.json` | Main worktree (the project's path) | `{ "version": 1, "review": {mode, templates, patterns}, "commands": [{name, command}], "automation": null \| {recipe} }`; `automation` is the ticket automation's recipe (see below) |
| `reviews.json` | Every worktree | `{ "version": 1, "files": { "<relative path>": "<fingerprint>" } }` |
| `ticket-<KEY>.md` | A worktree created from a Jira ticket | The ticket's summary, details and description |
| `questions-<KEY>.md` | A worktree of an automation run | Written by the agent when it has questions (path set by the recipe) |

**Trust** (`trust.rs`): `project.json` comes with the repository (a foreign clone, a `git pull`),
but its `automation` recipe runs a worktree command and starts an agent, and its saved commands are
typed into a terminal. Neither runs before the user trusted it on this machine. `trust.json` in the
state folder keeps, per project path, the SHA-256 of the canonical JSON (sorted keys, no whitespace)
of the `automation` block and of each trusted command (`{name, command}`); any change gives a new
hash. The backend enforces it: polling, starting a run (including the worktree command) and the Jira
transitions of a run need the current recipe hash to be trusted, and `run_saved_command` is the
only way the web view types a saved command and refuses untrusted ones. The web view shows every
value in full (worktree command, prompt, JQL, start mode, label rule, site, transitions; or the
command with its line breaks) with "Trust" and "Cancel" and passes the shown hash back, so a file
changed in between is refused. What the user writes in the recipe or commands dialog is trusted on
save (for commands only new or changed ones).

Rules: pretty-printed JSON with a fixed key order (sorted file keys) and a trailing newline, written
atomically and only when the user changes something; no absolute paths, user names or tokens.
Nothing is created for a project without settings. A missing file means defaults; a file that is not
valid JSON or has another `version` gives defaults plus a warning (⚠ next to the project) and is
never overwritten: saving fails until it is fixed or deleted. There is no file watcher; the app
re-reads `project.json` on window focus (and review marks with the worktree's git state). The review
marks file itself never needs a review.

**Migration** (`migration.rs`, on every start, a no-op once done): review scope and commands still in
`projects.json` go into `.shellharbor/project.json` of projects that have none yet (an existing
file wins), marks in the old `reviews.json` (keyed by absolute worktree path) go into each existing
worktree's `reviews.json` (marks already there win; marks of removed worktrees are dropped). The
state files are first copied to `<name>.bak-<YYYY-MM-DD>`; entries that cannot be written (folder
missing, broken file) stay in the state and are tried again on the next start.

## Several windows

Windows are labelled `main`, `main-2`, … (`app/src-tauri/src/windows.rs`, `app/src/windows.ts`).
Each window runs its own page with its own sidebar, selected worktree, open editors and its own
connection to the daemon (the daemon serves several clients; events of a connection go only to its
window). Shared between windows through `localStorage` plus a `harbor-sync` event
(`app/src/lib/share.ts`): the dock layout and browser tabs per worktree (`harbor.layout.v1`) and the
open viewer items (`harbor.files.v1`). Per window: the selection (`harbor.windows.v1`, which also
lists the windows to reopen at start; a window closed by the user is removed, quitting keeps all)
and expanded folders.

A terminal or browser tab is shown by one window only. Every window tells the backend which of them
its dock shows (`claim_tabs`); the first window gets a tab, the others show "Shown in another
window" with "Show here" (`take_tab`). When the owner stops showing it or closes, the tab passes to
another window that shows it. So a terminal never gets input or resizes from two windows, and a
browser tab's child webview exists once: it lives in the owning window and is moved with
`Webview::reparent` when another window takes it over. Editors are not exclusive: the same file
open in two windows has two separate buffers.

Quit (⌘Q) goes to the focused window, which asks once if any window has unsaved edits. Closing a
window asks only about its own edits (about all when it is the last one). Notifications and the
Dock badge come from one window (`main`, else the lowest number), and only while no window of the
app is focused; a bell cleared in one window is cleared in all.

A click on a notification opens what it is about (`src-tauri/src/notifications.rs`,
`lib/notifyTarget.ts`). On macOS the app bundle posts through the UserNotifications framework:
the request identifier carries the sending window and the target (session or worktree), the
notification center's delegate brings the window that shows the session's terminal (else the
sender, else `main`) to the front and sends it `notification-open`; the page then activates the
session and focuses its terminal, or selects the worktree. A newer notification about a session
replaces the older one. Outside an `.app` bundle (`tauri dev`), when the user denies permission,
and on Windows and Linux, the notification plugin posts instead; there a click only activates
the app (toast activation on Windows and XDG actions on Linux would need their own activation
handling). A click that launches a quit app opens nothing.

## Opening a session from other apps

Other tools (e.g. SessionPulse's status keypad) open the terminal of a Claude Code session with a
URL (`src-tauri/src/deeplink.rs`):

```
shellharbor://open?claudeSession=<Claude session id>&pid=<pid of the claude process>
```

- Both parameters are optional, at least one must be present. `claudeSession` is the session id
  Claude Code reports to hooks (`[A-Za-z0-9_-]`, at most 128 characters); `pid` is a decimal
  process id (`CLAUDE_PID`, or any process running inside the terminal). Unknown parameters are
  ignored; a malformed or repeated known one makes ShellHarbor ignore the link (it only comes to
  the front). Nothing from the URL is executed or used as a path.
- Resolution: the terminal whose shell runs the Claude process of `claudeSession` (looked up in
  SessionPulse's status files, as for the sidebar status), else the terminal whose shell is `pid`
  or one of its ancestors.
- Found: ShellHarbor comes to the front, the window that shows the terminal (else the focused
  window, else `main`) selects its worktree, restores it if minimized, activates it and focuses
  the terminal. Not found: ShellHarbor comes to the front with a short notice, no dialog.
- A link that starts ShellHarbor is opened once the sessions are loaded.
- Registration: the scheme is declared in `tauri.conf.json` (`plugins.deep-link`); the bundle
  registers it (macOS `CFBundleURLTypes` in Info.plist, the Windows installer, the Linux desktop
  file), and on Windows and Linux the app registers it again at start. There a link starts a
  second process, which hands it to the running app (single-instance plugin) and exits.

## Decisions

| Topic | Decision | Reason |
|---|---|---|
| Framework | Tauri 2 with React and Vite | Small native app, web components for terminal and editor |
| Terminal | xterm.js; WebGL renderer only while visible | WebKit allows only a few WebGL contexts |
| Git | `git` CLI instead of libgit2 | Same behaviour and config as in the user's terminal |
| Search | `git grep --untracked` | Always available, respects `.gitignore` |
| Shell | `$SHELL -l`, fallback `/bin/zsh` (Linux `/bin/sh`); `LANG` if unset from `AppleLocale` (macOS) or `C.UTF-8` (Linux). Windows: `pwsh.exe -NoLogo` if on `PATH`, else `powershell.exe -NoLogo`, no zsh integration, no `LANG`. `HARBOR_SHELL` overrides the program everywhere (e.g. `wsl.exe`) | Apps started from Finder get almost no environment; Linux desktop sessions pass theirs on; there is no settings file yet, so an environment variable selects WSL |
| New worktrees | `<parent>/<repo>.worktrees/<branch>` | Outside the repository, editable in the dialog |
| Viewer | Right of the terminals, can be maximised | Terminals stay the main area |
| "Finished" marker | Output bursts of at least 5 s that end while unseen, a bell, or an exit | Log lines of a dev server should not count |
| Review scope | One mode per project (include or exclude); templates plus own patterns; nothing chosen = everything | Simple to reason about; templates cover the usual "project files and tests, not the rest" |
| Review patterns | Small `.gitignore`-like subset: `dir/`, names without slash at any depth (also folder names), `**` | Predictable; template patterns such as `*.Tests` must match test projects anywhere |
| Templates | Defined in the UI code (`app/src/lib/review.ts`), suggested from marker files | Easy to extend; no file format to maintain yet |
| Review validity | FNV-1a fingerprint of the file content | A change after the review re-opens it; stable across Rust versions |
| Claude status | Read SessionPulse's status files (format v2), match by process tree (`proc_pidinfo`, Linux `/proc/<pid>/stat`, Windows Toolhelp32 snapshot) | No second hook; one source of truth for Claude Code states |
| Codex status | Parse OSC 7501 reports in each terminal's xterm (`lib/programStatus.ts`); `idle` after `working` = turn finished; Claude statuses and these share `AgentStatus` (`agent: "claude" \| "codex" \| …`) | Codex 0.174 emits them unprompted, so no hook, `notify` script or change to `~/.codex`; rollout files are held by Codex's app-server daemon, not the process in the terminal, and record no approvals; hooks would need the user's config |
| Claude subagents | `src-tauri/src/subagents.rs` lists `~/.claude/projects/*/<session>/subagents/agent-*.jsonl` (+ `.meta.json`) and reads a transcript from a byte offset up to the last complete line; status `done` from the meta file's `finished` flag, else `running`, or `stale` after 30 min of silence; polled (3 s list, 1 s open tab), only for sessions shown in the sidebar or with an open tab; tab `sub:<session>:<agent>` next to the docs, title in the layout (`subs`) | Subagents run inside the claude process (no TTY); no watcher on all of `~/.claude`; the parent transcript is not scanned (large, and background agents get their `tool_result` at launch) |
| Commit warning | Only for staged files in scope that are not reviewed | That is what the commit contains |
| Browser tabs | Native child webview per tab (`Window::add_child`, Tauri `unstable`), laid over the tab's slot; hidden while a tab is dragged or a palette, dialog or menu is open; capability bound to the app windows (`main`, `main-*`), navigation to app origins refused; lives in the window that shows it | Pages that refuse iframes load; history works |
| Platforms | macOS, Linux and Windows from one code base; macOS-only parts (`#[cfg(target_os = "macos")]`): app menu, Dock badge, disclaimed daemon spawn, `AppleLocale`, Homebrew git paths, browser-tab inset; Windows-only parts (`#[cfg(windows)]`): named pipe, detached spawn flags, ConPTY exit handling, Toolhelp32, console ctrl events, `CREATE_NO_WINDOW` for git, NSIS hooks | Linux uses `setsid` spawn, `/proc`, XDG paths, `git` from `PATH`, no menu bar (it would take Ctrl+C/V from the shell); Windows likewise has no menu bar, takes `git` from `PATH`, keeps state in `%LOCALAPPDATA%` and joins paths with `/` as git prints them |
| Integrations | Opt-in, `src-tauri/src/integrations/`: hosts in `integrations.json`, tokens in the OS credential store (`keyring`, service `ShellHarbor`, account `gitea:<host>` / `jira:<site host>`), never sent to the web view; HTTP with `reqwest` + rustls from Rust only, to configured hosts only, 5 s connect / 15 s total timeout, redirects only within the same origin; a worktree maps to a host by its `origin` remote (https, ssh and scp-like forms, longest matching base URL wins) | The web view's CSP stays closed; no server is contacted until the user adds one; the token cannot leak to the page or to another host |
| Gitea writes | Only "Push and create pull request" (`integrations/pulls.rs`), after the user confirmed the dialog: `git push -u origin <branch>` through the git CLI, then `POST /repos/{o}/{r}/pulls`; drafts by the "WIP:" title prefix (the API has no draft flag). `create_pull_request` is the one reusable flow for later automations | A write to a shared server is always a deliberate user action |
| Gitea review comments | Review tab: line comments of the submitted reviews, grouped by file and line; outdated = made on another commit and the line differs in the PR head (`git show <head>:<path>`, if available locally); "Send to Claude" types `file:line (author): comment` as a bracketed paste, never Enter | Read only; the user decides what Claude gets |
| Clean-up via pull requests | A clean worktree whose branch is not merged for git also counts when its pull request (the one the sidebar shows) is merged and the local tip is that PR's head or an ancestor; its branch is deleted with `-D` only while it still points to the checked commit | Catches squash and rebase merges without losing later local commits |
| Gitea state | Pull request of the branch from the 50 most recently updated pulls (open first, same repository only); review state from each reviewer's latest non-dismissed approval or change request; combined status of the PR head, else of the branch's upstream commit. The UI polls (`app/src/integrations.ts`) every 60 s for expanded projects, on focus and after a push or fetch seen in the git status, doubling the interval per error up to 15 min; Rust caches answers for 20 s so several windows share them | Gentle on the server, no webhooks or listening sockets needed |
| Jira Cloud | `integrations/jira.rs`: REST API v3 with Basic auth (e-mail + API token), only `https://<name>.atlassian.net`. The issue key comes from the branch name (`feature/ABC-123-x`, `claude/abc-123` → `ABC-123`) and counts only if its project exists on the site (project keys cached 10 min); branch names without a key-like part cause no request. Chip polled like the Gitea state (`app/src/jira.ts`). Writes (transitions, comments) only on explicit action or a caller's request; ADF ↔ Markdown in `jira_adf.rs`. *New worktree from ticket* writes `.shellharbor/ticket-<KEY>.md` into the new worktree, without any ignore entry | No false chips from branch names like `release-2024-01`; the user decides what is committed |
| Ticket automation | Recipe `automation` in `project.json` (`integrations/automation.rs`: parsing, defaults, prompt, label rule, comment format; `automation_run.rs`: commands and run state in `automation.json`). The web view drives it (`app/src/automation.ts`): every window reads the overview every 5 s (no network); the leading window polls each enabled recipe's JQL every 2 min (`POST /search/jql`, 50 tickets) and checks who added the label in the changelog (cached 10 min, again right before a start), checks runs every 15 s (questions file fingerprint; comments of a ticket waiting for answers at most once a minute) and finishes a run when the agent was seen working and stayed idle for 20 s (agent status, or terminal output without one) with commits ahead of the base (`git log base..HEAD`). Answers are pasted into the terminal, prefixed as ticket input, only while the run's agent reports a status and waits for input (idle, done, or waiting for input; not ended, working, or at a permission prompt); they are sent with Enter only if their author passes the label rule (`self`/`accounts`; with `anyone` every answer is only inserted), else inserted without Enter. `lastComment` moves on only after delivery (`automation_delivered`). The recipe needs trust (above); automatic starts skip tickets whose run was dismissed or finished (until a click) and failed starts (retried after 5 min, doubling up to 6 h). The worktree command runs in the main worktree through the login shell (5 min limit) and only gets `{key}` `{branch}` `{slug}` `{base}`, never ticket text; `{base}` must be a plain branch name like `{branch}`; the prompt is passed after `--` (both CLIs end their options there), never with a leading `-`, as one quoted argument without control characters | Ticket text and comments are untrusted input: they never choose hosts, commands or paths; the run never pushes, the pull request stays a click |
| Title bar | Windows: window without system decorations (`windows.rs`), the page draws the bar (`app/src/TitleBar.tsx`); macOS and Linux keep the system's | The system bar is white there and does not fit the dark app |
| Shortcuts | ⌘ on macOS, Ctrl+Shift on Linux/Windows (⌘⇧ → Ctrl+Shift+Alt); one helper `app/src/lib/keys.ts`; texts are written with ⌘ and converted at runtime | Ctrl alone belongs to the shell; exception on Windows, as in Windows Terminal: Ctrl+V pastes and Ctrl+C copies a selection |
