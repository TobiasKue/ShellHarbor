<p align="center">
  <img src="docs/images/icon.png" alt="ShellHarbor icon: a shell prompt as a sailing boat" width="128">
</p>

<h1 align="center">ShellHarbor</h1>

<p align="center">A safe harbor for your terminals: projects, git worktrees and shells in one window, for macOS, Linux and Windows.</p>

<p align="center">
  <img src="docs/images/overview-diff.png" alt="Sidebar with projects, worktrees and terminals showing Claude and Codex status, subagents and a dev-server chip; a Claude terminal, the change list and a diff" width="820">
</p>

<p align="center"><em>Screenshots show the user interface with made-up demo data.</em></p>

ShellHarbor groups your terminal sessions by **project → git worktree → terminal**, so you
keep track of many parallel tasks (for example several coding agents, each in its own worktree).
Next to the terminals, every worktree has a file tree, an editor, its git changes with diff and
merge views, a review list and a search.

Terminals run in a small background service, `harbor-daemon`. Quitting or restarting the app does not
stop them; the next start reattaches with the full scrollback.

> **Status: early development.** Everything below is implemented and covered by automated tests
> where it is logic; real-world use has just started, so expect rough edges. The user interface is
> available in German and English and follows the system language.

## Features

* **Projects and worktrees.** Open any folder or git repository. Worktrees are listed with branch,
  changes, ahead/behind and conflicts; create (new or existing branch, remote branches included)
  and remove them from the app. "Clean up merged worktrees" (project context menu) removes clean
  worktrees whose branch is merged into the default branch (squash merges are not detected).
* **Terminals that survive.** Tabs or a grid per worktree, rename by double-click, search in the
  scrollback (⌘F), ⌘-click on `path:line` to open the file, on a directory to open it in Finder. A dot shows whether a terminal is busy,
  quiet, finished while you looked elsewhere, or exited; notifications (and on macOS a Dock badge) for
  the latter.
* **Files.** File tree with git colors, Monaco editor with save and reload on outside changes,
  quick open (⌘P), full-text search via `git grep` (⌘⇧F).
* **Changes.** Staged, unstaged, untracked and conflicting files, or everything that differs from
  another branch. Diff view (editable on the working-tree side), stage, unstage, discard, commit.
  "What did this session change?" (terminal context menu, command palette, offered when a Claude
  session finishes) lists only the files changed since the terminal or its latest agent run started.
* **Merge view.** Ours, theirs and the result with every conflict highlighted; take ours, theirs or
  both per conflict, then mark the file as resolved.
* **Review.** Per project, choose what needs a review: templates for project types (.NET, Angular,
  Node, Rust, Python, CI), which can be combined and are suggested from the files found, plus own
  patterns such as `src/Domain/` or `*.sql`; or review everything except some patterns. Changed
  files in scope are listed and marked in the file tree; confirm each one, "reviewed → next" in the diff.
  A review stays valid only while the file keeps the content it had. Committing staged files that
  were not reviewed asks first.
* **Claude Code status.** With the [SessionPulse](https://github.com/TobiasKue/SessionPulse) Claude
  plugin installed, every terminal running Claude Code shows its state (working with the current
  tool, waiting for permission or an answer, finished), task progress and session title; waiting
  and finished sessions raise a notification. ⌘J jumps to the next waiting session across all
  projects and worktrees (oldest first), then to those that finished while you looked elsewhere.
  Other tools open a session's terminal with `shellharbor://open?claudeSession=<id>&pid=<pid>`
  (see [docs/architecture.md](docs/architecture.md#opening-a-session-from-other-apps)).
* **Claude Code subagents.** Below such a terminal the subagents of its Claude session are listed
  with status and running time; a click opens a live, read-only transcript in a tab (task,
  assistant text, tool calls with expandable results, final report). Subagents run inside the
  `claude` process, so there is no terminal to attach to; the app reads Claude Code's transcripts
  in `~/.claude/projects/` locally.
* **Codex CLI status.** Terminals running [Codex CLI](https://github.com/openai/codex) show its
  state (working, waiting for approval or an answer, turn finished) with no setup: Codex reports it
  to the terminal itself (OSC 7501). Waiting and finished raise the same notification, and ⌘J
  visits them like Claude sessions. A small tag in the sidebar says which agent it is.
* **Saved commands per project** (▶ next to the project, or "Edit Saved Commands" in the palette):
  name a shell command such as `npm test` once and run it from the palette in a new terminal tab
  of the selected worktree. Stored with the review scope in `.shellharbor/project.json` in the
  repository, review marks in `.shellharbor/reviews.json` of each worktree; commit them to share
  them with your team, or ignore the folder yourself.
* **Gitea pull requests and CI** (opt-in, *Integrations*). Under each worktree its branch's pull
  request (number, state, review mark) and CI state; notifications when CI turns red or a review
  arrives. *Push and Create Pull Request* pushes the branch and opens the pull request after you
  confirm it. The Review tab lists the pull request's line comments by file and line and can type
  them into the worktree's Claude terminal. "Clean up merged worktrees" also finds branches merged
  through a pull request (squash and rebase merges included).
* **Jira Cloud tickets** (opt-in, *Integrations*). A worktree whose branch names a ticket
  (`feature/ABC-123-…`) shows a chip with its key, status and summary; a click opens the ticket, the
  context menu moves it to another status after a confirmation. *New Worktree from Jira Ticket*
  searches tickets, proposes the branch, can save the ticket as `.shellharbor/ticket-<KEY>.md` and
  start Claude Code on it.
* **Ticket automation** (opt-in per project). Tickets matching the project's recipe (JQL and label)
  show as *ready*; a start (by click, or automatically once you trusted the recipe) creates the
  worktree, moves the ticket and runs Claude Code or Codex with the ticket. Questions of the agent
  are posted to Jira, answers typed into the session; at the end the ticket moves to review and the
  pull request is a click away. The recipe lives in `.shellharbor/project.json`; it runs only after
  you confirmed it on this machine with its full command and prompt, and again after every change.
* **Dev servers.** A local URL printed in a terminal (`http://localhost:5173` from Vite, Next,
  `ng serve`, ASP.NET, Django …) appears as a chip next to the terminal while the server runs; a
  click opens it in a browser tab of the worktree. The command palette lists which port belongs to
  which worktree.
* **Command palette** (⌘⇧P) for worktrees, terminals, dev servers and commands.
* **Several windows** (⌘⇧N), each with its own worktree selection; a worktree's layout is shared,
  and a terminal or browser tab is shown in one window at a time.

<p align="center">
  <img src="docs/images/merge-view.png" alt="Merge view with ours, theirs and the result with conflict markers" width="820">
</p>

## Requirements

* macOS 13.3 or later on Apple silicon (Intel builds from source should work but are untested), or
* Linux x86_64 with WebKitGTK 4.1 (Ubuntu 22.04 or later, Debian 12, Fedora 39 or comparable), or
* Windows 10 (1809) or later, x86_64, with the WebView2 runtime (part of Windows 11; the installer
  fetches it on Windows 10 if missing)
* git (on Linux and Windows: on your `PATH`, e.g. Git for Windows)
* for Gitea and Jira tokens on Linux: a Secret Service provider such as GNOME Keyring or KWallet

## Installation

**macOS:** download `ShellHarbor-X.Y.Z-macos-arm64.zip` from the [releases](../../releases), unpack it
and move the app to *Applications*. The app is only ad-hoc signed, not notarized: on macOS 15 and
later the first start is refused; then click *Open Anyway* next to the message about ShellHarbor
under *System Settings → Privacy & Security* (on macOS 13 and 14 a right click → *Open* is enough).

**Linux:** download from the [releases](../../releases) either the Debian package or the AppImage:

```sh
sudo apt install ./shellharbor_X.Y.Z_amd64.deb      # Debian, Ubuntu; pulls in WebKitGTK
# or
chmod +x ShellHarbor-X.Y.Z-linux-x86_64.AppImage && ./ShellHarbor-X.Y.Z-linux-x86_64.AppImage
```

The AppImage needs FUSE 2 (`sudo apt install libfuse2` on Ubuntu 22.04, `libfuse2t64` on 24.04)
and WebKitGTK 4.1 from the system. It copies `harbor-daemon` to the state folder before starting it,
because the AppImage's mount disappears when the app quits while the daemon keeps running.

**Windows:** download from the [releases](../../releases) the installer
`ShellHarbor-X.Y.Z-windows-x64-setup.exe` (installs for your user, no admin rights) or the
`ShellHarbor-X.Y.Z-windows-x64.msi`. The builds are not signed, so **SmartScreen** warns
("Windows protected your PC") on the first start: click *More info* → *Run anyway*. Terminals
start PowerShell 7 (`pwsh`) if installed, else Windows PowerShell; for WSL or `cmd` see
[Shell and environment](docs/configuration.md#shell-and-environment). Updating or uninstalling with
the setup program stops the background service and so ends open terminals; before installing an
MSI over a running version, run `harbor-daemon stop` yourself.

To build it yourself, see [Development](#development).

## Keyboard shortcuts

On Linux and Windows, Ctrl alone belongs to the shell, so every ⌘ below is **Ctrl+Shift** there and every
⌘⇧ is **Ctrl+Shift+Alt** (⌘T → Ctrl+Shift+T, ⌘⇧P → Ctrl+Shift+Alt+P); only saving in the editor is
Ctrl+S. Copy and paste in the
terminal are Ctrl+Shift+C / Ctrl+Shift+V (on Windows also
Ctrl+V, which also hands images to Claude Code and Codex, and Ctrl+C while text is selected), links open with Ctrl + click. The app shows the
shortcuts in the form of the running platform.

| Shortcut | Action |
|---|---|
| ⌘T / ⌘W | New terminal / close terminal (in the editor: close file) |
| ⌘1…9, ⌘⇧[ ⌘⇧] | Select / cycle terminals |
| ⌘↑ ⌘↓ | Previous / next worktree |
| ⌘G | Tabs ↔ grid |
| ⌘N / ⌘O | New worktree / open project |
| ⌘⇧N | New window |
| ⌘P / ⌘⇧P | Find file / go to worktree, terminal or command |
| ⌘⇧F / ⌘F | Search in files / in the terminal |
| ⌘B / ⌘E | Toggle file panel / viewer |
| ⌘S | Save file |
| ⌘K | Clear terminal |
| ⌘J | Next terminal that needs you (Claude Code or Codex waits, or finished unseen) |
| ⌘ + click | Open a link or `path:line` from the terminal |

## Background service

`harbor-daemon` keeps the terminals. It starts with the app and keeps running after you quit it.

```sh
/Applications/ShellHarbor.app/Contents/MacOS/harbor-daemon status   # list sessions
/Applications/ShellHarbor.app/Contents/MacOS/harbor-daemon stop     # end it and all terminals
```

On Linux the binary is `/usr/bin/harbor-daemon` (deb) or, from an AppImage,
`~/.local/state/shellharbor/bin/harbor-daemon`. On Windows it is `harbor-daemon.exe` next to
`ShellHarbor.exe` in the installation folder; it runs without a console window and is reached
through the named pipe `\\.\pipe\shellharbor-<user>`, which only your account can open.

State, settings and the log live in `~/Library/Application Support/ShellHarbor/` on macOS, in
`$XDG_STATE_HOME/shellharbor/` (default `~/.local/state/shellharbor/`) on Linux and in
`%LOCALAPPDATA%\ShellHarbor\` on Windows. The app has no telemetry, update check or account;
it uses the network only where you direct it (browser tabs, `https://` images in a previewed file,
Gitea hosts and Jira Cloud sites you add under *Integrations*),
see [docs/privacy.md](docs/privacy.md).

## Configuration

Terminals start your login shell with `TERM_PROGRAM=ShellHarbor`. There is no
settings file; see [docs/configuration.md](docs/configuration.md) for the
environment, git and the review pattern rules. What is stored and where:
[docs/privacy.md](docs/privacy.md).

## Troubleshooting

* **"Daemon speaks protocol X, the app Y":** an older `harbor-daemon` is still running
  after an update. Quit the app, run `harbor-daemon stop` (this ends its
  terminals) and start the app again.
* **A command is not found in a terminal but works in Terminal.app:** your
  `PATH` is set in a file a login shell does not read. Put it in `.zprofile`
  or `.zshrc`, then open a new terminal.
* **The app does not open ("unidentified developer", "cannot be verified"):** on macOS 15 and later
  click *Open Anyway* under *System Settings → Privacy & Security* after the first attempt; on
  macOS 13 and 14 right click → *Open*. On Windows ("Windows protected your PC"): *More info* →
  *Run anyway*.
* **Git shows a different version or config than in your terminal:** see
  [git](docs/configuration.md#git) for which git is used.
* **Log of the background service:**
  `daemon.log` in the state folder (see [Background service](#background-service)).
* More in [docs/LESSONS.md](docs/LESSONS.md).

## Uninstall

```sh
/Applications/ShellHarbor.app/Contents/MacOS/harbor-daemon stop
rm -rf /Applications/ShellHarbor.app \
  ~/Library/Application\ Support/ShellHarbor \
  ~/Library/WebKit/shell-harbor ~/Library/Caches/shell-harbor
```

On Linux: `harbor-daemon stop`, then `sudo apt remove shellharbor` (or delete the AppImage) and
`rm -rf ~/.local/state/shellharbor ~/.local/share/dev.shellharbor.app ~/.cache/dev.shellharbor.app`.

On Windows: uninstall ShellHarbor under *Settings → Apps* (this stops the background service),
then delete `%LOCALAPPDATA%\ShellHarbor` and `%LOCALAPPDATA%\dev.shellharbor.app`.

Settings in your repositories (`.shellharbor/` folders) stay; delete them there if you do not keep them.

## Development

You need Rust (stable), Node.js 24 and the Xcode command line tools; on Linux instead the
WebKitGTK development packages (Debian/Ubuntu: `libwebkit2gtk-4.1-dev libgtk-3-dev
libayatana-appindicator3-dev librsvg2-dev patchelf libdbus-1-dev`); on Windows the Visual Studio
C++ build tools and Git for Windows (run `npm run build` as `bash scripts/build-app.sh` from Git
Bash; it makes the NSIS installer and the MSI).

```sh
cd app
npm ci
npm run dev        # app with hot reload; builds harbor-daemon first
npm run dev:web    # only the UI in a browser with demo data, http://localhost:1420
npm run build      # ShellHarbor.app in target/release/bundle/macos/ (Linux: appimage/, deb/; Windows: nsis/, msi/)
```

Checks (the same as CI):

```sh
cargo fmt --all --check && cargo clippy --all-targets -- -D warnings && cargo test
cd app && npm run lint && npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/architecture.md](docs/architecture.md).

## Roadmap

| | Milestone | Status |
|---|---|---|
| M0 | Repository, docs, CI, release pipeline | done |
| M1 | Background service, projects, worktrees, terminals | done |
| M2 | File tree, editor, diff and merge views | done |
| M3 | Search, commit, palette, notifications | done |
| M4 | Review with templates | done |
| M5 | Freely arrangeable layout, browser panel, several windows | done |
| M6 | Signed and notarized builds | open (needs an Apple Developer account) |
| M7 | English user interface | done |

## License

[MIT with Commons Clause](LICENSE): everyone may use, change and share ShellHarbor free of charge,
privately and commercially, but may not sell it or a product or service whose value comes
substantially from it. Because of that condition it is source-available, not open source. Use of the
app is covered by the [EULA](EULA.md). Included open-source components and their licenses are listed
in `THIRD_PARTY_NOTICES.md`, which is generated at build time by `scripts/third-party-notices.py`.
Every release attaches it and every bundle ships it next to `LICENSE` and `EULA.md` (macOS:
`ShellHarbor.app/Contents/Resources`; Linux and Windows: the app's resource directory).

© 2026 Tobias Küpers. ShellHarbor is an independent project and is not affiliated with, endorsed
or sponsored by Anthropic, OpenAI, Apple, Microsoft, GitHub, Atlassian or the Gitea project. Claude
and Claude Code are trademarks of Anthropic, PBC; Codex and OpenAI are trademarks of OpenAI; macOS
is a trademark of Apple Inc.; Windows and PowerShell are trademarks of Microsoft Corporation;
Atlassian and Jira are trademarks of Atlassian; Gitea is a trademark of its owner. These and all other
names are used only to describe compatibility and belong to their owners.
