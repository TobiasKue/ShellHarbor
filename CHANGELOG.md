# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.2] - 2026-12-29

### Changed
- Windows: a dark title bar in the style of the app, with the project and branch in the middle,
  replaces the white one of the system.

### Fixed
- Windows: Ctrl+V also pastes images into Claude Code and Codex; Claude Code only took them with
  Alt+V.

## [0.2.1] - 2026-12-28

### Added
- Programs in terminals can use the microphone on macOS, such as voice input in Claude Code;
  macOS asks for permission.
- Images and PDFs opened outside the projects have a preview, and HTML and Markdown previews there
  load their relative images.

### Changed
- Quick open and search also find ignored files outside ignored folders, such as
  `appsettings.json` and `.env`.
- A click on a tab's header puts the keyboard on its content, so typing goes there.

### Fixed
- Windows: Ctrl+V pastes in terminals, and Ctrl+C copies while text is selected (without a
  selection it still interrupts the program), as in Windows Terminal.
- Trusting and running saved commands, trusting a ticket automation recipe and confirming delivered
  Jira answers were denied by the app's own permission list in 0.2.0.
- ⌘-click (Ctrl-click) on a link in a terminal is no longer also sent to programs that report
  mouse events, which then opened the link themselves.

## [0.2.0] - 2026-12-12

### Security
- Text from others typed into a terminal (review comments, Jira answers) loses all control
  characters, so it can neither end the bracketed paste nor send keys; the worktree command of
  the automation checks the ticket key and branch again before they reach the shell.
- Settings from a repository no longer run without consent: the ticket automation recipe and saved
  commands in `.shellharbor/project.json` are shown in full and must be trusted on this machine
  first, and again after every change (`trust.json` in the state folder, enforced by the backend).
  The agent's prompt is passed after `--` and never starts with `-`; `{base}` is checked like
  `{branch}`.
- Jira answers are typed into the agent's terminal only while the agent waits for input there, and
  sent with Enter only for authors the label rule allows (others are inserted without Enter). An
  answer that cannot be delivered stays pending instead of being lost.
- Dismissed, finished and failed automation runs no longer restart by themselves: they start again
  only by click, failed starts are retried with a growing wait.
- Jira ticket titles and dropped file names can no longer run code in the terminal: they are
  quoted for the shell the terminal actually runs (POSIX, fish, PowerShell with all apostrophe
  variants, cmd.exe without `"`, `%`, `!`; a form literal in every shell when unknown), control
  characters are dropped, and with a saved ticket file the "start Claude" prompt names only the
  key and the file, not the title.

### Added
- Other apps open a Claude Code session's terminal with `shellharbor://open?claudeSession=<id>&pid=<pid>`
  (e.g. SessionPulse's status keypad): ShellHarbor comes to the front and shows the terminal in its
  window, restored if minimized; an unknown session shows a short notice. Contract in
  `docs/architecture.md`.
- Minimize a terminal ("–" on its tab or the context menu): its tab goes away, it keeps running, and a click on it in the sidebar opens it again.
- A click on a notification (macOS app) brings ShellHarbor to the front and opens what it is
  about: the session with its terminal focused, or for pull request, CI and automation news the
  worktree (an automation run's session while it exists). The window that shows the session's
  terminal opens it. A newer notification about a session replaces the older one. Windows,
  Linux and `tauri dev` keep the previous notifications, where a click only activates the app.
- Subagents started with their own worktree show it: under their session with `⎇ <branch>`, and
  while they run also under that worktree ("from <session>"), so it does not look idle.
- Preview tab, as in VS Code or Rider: a file or diff opened with a single click (file tree,
  changes, review, search, *Reviewed → Next*) shows in an italic tab that the next one replaces.
  A double click on the tab or the entry, or an edit, keeps it open.
- Review tab: once set up, the review rules fold into one line (mode, number of templates and
  patterns) with *Expand*; folded or not is remembered per project.
- Integrations (opt-in): add Gitea hosts with an access token under *Integrations* (command
  palette or a project's context menu) and test the connection. Tokens are kept in the OS
  credential store, host URLs in `integrations.json`; the app talks to these hosts only, and to
  none while none is configured.
- Gitea pull requests and CI in the sidebar: a line under a worktree shows its branch's pull
  request (`#12`, coloured by open/draft/merged/closed, review mark) and a CI dot; tooltips list
  review state, review comments and checks, a click opens the page in a browser tab of the
  worktree. Polled every minute, on focus and after a push or fetch, with backoff on errors;
  notifications when CI turns red or a pull request gets a review or a change request.
- Push and create a Gitea pull request for a worktree (its context menu, the command palette or
  `+ PR` in its sidebar line): base branch (the repository's default), title and description
  prefilled from the branch and its commits, draft option; pushes with `git push -u` and creates
  the pull request only after you confirm.
- Gitea review comments in the Review tab: the pull request's line comments grouped by file and
  line, outdated and resolved ones marked; a click opens the file at the line, "Send to Claude"
  types the open ones into the worktree's Claude terminal without pressing Enter.
- Clean up merged worktrees also finds branches whose Gitea pull request was merged (squash and
  rebase merges included), marked as such in the dialog.
- Jira Cloud (opt-in): add a site (`https://<name>.atlassian.net`) with your account e-mail and an
  API token under *Integrations*. A worktree whose branch names a ticket (`feature/ABC-123-…`,
  `claude/abc-123`) shows its key, status colour and summary on the line under its name; the
  tooltip lists assignee, type and priority, a click opens the ticket in a browser tab, the context
  menu moves it to another status after a confirmation.
- New worktree from Jira ticket (command palette, a project's context menu): search tickets (your
  open ones first), adjust the proposed branch `feature/<KEY>-<summary>`, and optionally save the
  ticket as `.shellharbor/ticket-<KEY>.md` in the new worktree and start Claude Code there with
  the ticket.
- Ticket automation (opt-in per project, *Ticket Automation …* in a project's context menu or the
  palette): tickets matching the recipe's JQL (default: open tickets labelled `readyforai`) whose
  label was set by an allowed account (default: the connected Jira account, checked in the
  ticket's history) show as *ready* under the project. *Start* (or automatic start, up to the
  parallel limit) creates the worktree (built in or by an own command), saves the ticket file,
  moves the ticket to the start status and runs Claude Code or Codex with the start prompt.
  Questions the agent writes to its questions file are posted as a Jira comment with separate
  sections for developer and requester; new comments are typed into the session. Once the agent is
  idle with commits ahead of the base, the ticket moves to review and the run's chip offers *push
  and create pull request*. Optional time limit (notification only). The recipe lives in
  `automation` of `.shellharbor/project.json`; the default start prompt and section headings are
  app settings.

### Changed
- The open, focused terminal is highlighted in the sidebar (background and accent edge), not only by a brighter name.
- README, `SECURITY.md`, `EULA.md` and `docs/privacy.md` describe the Gitea and Jira integrations,
  the ticket automation and the `shellharbor://open` link; the macOS install hint covers macOS 15
  (*Open Anyway* under *Privacy & Security*).
- Confirming the last open file of a review closes its preview tab.
- Notices (agent finished, errors, restore offer) sit in their own strip under the workspace instead of floating over the terminal; a click on the "done" notice shows the changes, only the button on the right closes it.
- Sidebar markers say what they are: changed files as `±n`, CI in words and the `+ PR` offer next to the branch name (`CI ok`, `CI running`, `CI failed`), unseen output as a `new` tag; session dots show only the session's state and the extra dot on the worktree row is gone.
- Clicking a session in the sidebar puts the keyboard focus into its terminal.

- Project settings move into the repository, into a `.shellharbor/` folder meant to be committed:
  review scope and saved commands in `.shellharbor/project.json` of the main worktree, review marks
  per worktree in `<worktree>/.shellharbor/reviews.json` (relative paths and content fingerprints
  only). The app state keeps only the list of projects and the worktree order. On the first start
  existing settings and marks are moved there once; `projects.json` and `reviews.json` are backed up
  as `*.bak-<date>` in the state folder, and projects without settings get no folder. ShellHarbor
  adds nothing to `.gitignore` or `.git/info/exclude`; a file that cannot be read is shown with a
  warning and never overwritten. Changes on disk (a checkout, an edit) are picked up on window focus.
- The user interface is type-checked with TypeScript 7 (the native compiler), up from 5.9. No
  tool in `app/` uses the TypeScript API, so nothing else changes.
- `windows-sys` 0.61 → 0.101 for the named-pipe and process code on Windows; no code changes.

### Fixed
- Files in `.shellharbor/` are no longer written or read through symbolic links: a repository that
  brings `.shellharbor` itself, a settings or ticket file, a leftover temp file or the automation's
  questions file as a link gets an error instead of a write to (or read from) the link's target.
- The ticket file no longer contains names of people mentioned in the description; mentions are
  written as `@user`.

- Terminals no longer show a mix of old screens after reopening the app: the background service
  remembers the terminal size the output was written for, and the scrollback is replayed at those
  sizes before the terminal takes the size of its view. Takes effect once the background service
  was restarted.

## [0.1.0] - 2026-12-09

Tagged but never published as a release; 0.2.0 is the first published version.

### Added

- Drop files onto a terminal: their paths are typed in, quoted for the shell (as in Terminal.app),
  so Claude Code can attach dropped images and files. macOS reads the paths from the drag
  pasteboard, Linux from the drop's URI list; not yet on Windows.
- Merge view: the Ours and Theirs panes mark the lines each side changed against the merge base
  (background, gutter bar, scrollbar marks, removed lines as a red rule); conflicts in the result are
  stronger coloured with gutter bars and shown in the scrollbar; stepping through conflicts scrolls
  both sides to the matching place.
- Terminal rows in the sidebar wrap their dev-server chips onto a second line when name and
  agent status need the space.
- Resizable project sidebar: drag its right edge (180–640 px), double-click to reset; the width is
  kept across restarts.
- `harbor-daemon`: background service that owns the terminals (PTYs) with a 4 MiB scrollback each,
  so sessions survive quitting the app; `status` and `stop` commands (`stop` waits until the daemon
  has exited).
- App (Tauri 2): projects, git worktrees (create, remove, status) and terminals in tabs or a grid;
  activity, attention and exit markers, notifications and Dock badge; reopening terminals after
  a reboot.
- File tree, Monaco editor, quick open, full-text search (`git grep`), file links in terminal
  output, search in the terminal.
- Changes against HEAD or another branch, diff view, merge view for conflicts, stage, unstage,
  discard, commit.
- Review: per-project scope from combinable templates (.NET, Angular, Node, Rust, Python, CI) and
  own patterns (include or exclude), review list and markers in the file tree,
  reviews bound to file content, warning before committing unreviewed files.
- Command palette, keyboard shortcuts, guard against quitting with unsaved files.
- Browser tabs as native webviews: every page loads and back and forward work across sites;
  browser tabs get no access to the app's commands.
- Claude Code subagents: under a terminal running Claude Code, the sidebar lists the session's
  subagents (description, type, status, elapsed time; folded into "N subagents" when there are
  many, finished ones fade and hide after 10 minutes). A click opens a read-only, live transcript
  in a tab of the worktree: task, assistant text, compact tool calls with expandable input and
  result, the final report highlighted. Read locally from Claude Code's own transcripts under
  `~/.claude/projects/`; the working status also says how many subagents are running.
- Codex CLI status: terminals running Codex show working, waiting for approval or an answer, and
  finished turns, with the same notification, attention marker and ⌘J stop as Claude Code. No
  setup and no change to `~/.codex`: Codex reports its state to the terminal (OSC 7501), which
  ShellHarbor parses; other programs using that protocol show up too. The sidebar tags each status
  with its agent ("Claude", "Codex").
- Saved commands per project: name and shell command, edited via ▶ next to the project or the
  command palette, stored in `projects.json` (not in the repository). The palette (⌘⇧P) runs one
  in a new terminal tab of the selected worktree, named after the command.
- Jump to the next waiting session (⌘J, Ctrl+Shift+J on Linux/Windows, and in the command
  palette): cycles through the terminals of all projects and worktrees whose Claude Code or Codex
  session waits for you, oldest first, then those that finished unseen; a short notice if none
  does.
- Dev-server detection: a local URL a terminal prints (`http://localhost:5173`, `127.0.0.1`,
  `0.0.0.0`, `[::1]`; Vite, Next, `ng serve`, ASP.NET, Django, Flask …) shows as a chip in the
  line under the terminal's sidebar row while the port answers; a click opens it in a browser tab of the worktree.
  The worktree tooltip and the command palette list running servers with their worktree. Entries
  disappear when the server stops or the terminal exits.
- "What did this session change?" (terminal tab or sidebar context menu, command palette, and a
  banner when a Claude session finishes): the Changes panel shows exactly the files changed since
  the terminal was opened, or since the latest agent run in it started, committed ones included,
  each with a diff against its content at that moment. Works for any program; the start state is
  a snapshot of the working tree written as a git tree object (the user's index stays untouched).
- "Clean up merged worktrees" (project context menu, command palette): lists linked worktrees
  without local changes whose branch is merged into the default branch, removes the chosen ones
  without force and, only if ticked, deletes their branches with `git branch -d`. Branches that
  were never committed on and squash or rebase merges are left out.
- Terminal links for directories and extensionless files (anything with a slash, e.g. `src/lib`,
  `./build/`): ⌘-click opens a directory in the file manager. File and directory links that wrap
  onto the next row are recognised as a whole.
- Linux support (x86_64, WebKitGTK 4.1): AppImage and Debian package in the releases, Linux in
  CI. State lives in `$XDG_STATE_HOME/shellharbor` (default `~/.local/state/shellharbor`), git is
  taken from `PATH`, `LANG` from the environment. Shortcuts use Ctrl+Shift instead of ⌘
  (Ctrl+Shift+Alt for ⌘⇧), terminal copy/paste Ctrl+Shift+C/V, links open with Ctrl + click; the
  app shows shortcuts in the platform's form. No menu bar and no Dock badge on Linux.
- Windows support (x86_64, WebView2): NSIS installer (per user) and MSI in the releases, Windows
  in CI. The daemon listens on a named pipe only your account can open, runs detached without a
  console window and keeps terminals in ConPTY; terminals start PowerShell 7 if installed, else
  Windows PowerShell. State lives in `%LOCALAPPDATA%\ShellHarbor`, SessionPulse status in
  `%USERPROFILE%\.sessionpulse`. Builds are unsigned (SmartScreen warns on first start).
- `HARBOR_SHELL` selects the program for new terminals on every platform, e.g. `wsl.exe` or
  `cmd.exe` on Windows.
- Claude Code status per terminal (working, waiting, finished, task progress, title), read from
  the status files of the SessionPulse Claude plugin; notifications when a session waits or finishes.
- "Close Project" in the command palette.
- English user interface: German or English, chosen from the macOS system language (German if the
  first preferred language is German). Error messages of the daemon and the app backend are now English.
- Terminal file links resolve relative to the shell's current directory after `cd` (OSC 7),
  falling back to the worktree. zsh reports it via a minimal shell integration (`ZDOTDIR`
  wrapper that loads your own startup files); other shells can emit OSC 7 themselves.
- Sidebar order by drag and drop (or ⌥↑/⌥↓ on a focused row): projects, worktrees within a project
  and terminals within a worktree. Worktree order is saved with the project, terminal order in the
  session meta of the daemon; new items go to the end.
- Several windows: "New Window" (⌘⇧N, Window menu, command palette) opens another window with its
  own sidebar and selected worktree, e.g. for an ultrawide screen. The layout of a worktree is the
  same in all windows. A terminal or browser tab is shown in one window at a time; another window
  showing the same worktree offers "Show here". Windows and their selection come back after a restart.
