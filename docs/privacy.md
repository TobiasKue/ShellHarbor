# Privacy and transparency

ShellHarbor has no telemetry, update check, crash reporting or account, and it sends none of your
data anywhere. Neither the app nor `harbor-daemon` talks to a server of its own. The network is used
only where you direct it:

* **Browser tabs** load the address you open in them, any web site (see [Browser tabs](#browser-tabs)).
* **The Markdown and HTML preview** loads images and other resources that the previewed file
  references by `http(s)` URL (badges in a README, for example), like a browser would. Scripts in
  an HTML file do not run.
* **Dev-server detection** checks whether a local URL printed in a terminal still answers, by
  opening a TCP connection to that port on the loopback interface (127.0.0.1 and ::1) every few
  seconds. Nothing leaves the machine.
* **Programs you start in its terminals** (shells, agents, `git fetch`, package managers) use the
  network as they would in any other terminal.
* **The Windows installers** download Microsoft's WebView2 runtime if it is missing (Windows 10).

The app itself runs git only on local data (status, diff, stage, commit, worktrees, branches); it
never fetches, pulls or pushes. Git runs with the repository's own configuration, see
[What it can access](#what-it-can-access).

One exception you trigger yourself: the Markdown and HTML previews show images
a file references by `https://` URL, so opening such a file (a README with
badges, for example) loads those images from their hosts. The app's content
security policy allows nothing else from the network: no remote scripts,
stylesheets, fonts or frames, and no plain `http://` images.

## What is stored

In `~/Library/Application Support/ShellHarbor/` (Linux: `~/.local/state/shellharbor/`; folder mode 0700; Windows: `%LOCALAPPDATA%\ShellHarbor\`, protected by the default permissions of your profile (your account, SYSTEM, administrators)):

| File | Content |
|---|---|
| `projects.json` | Paths and names of the opened projects, their review scope (templates and patterns) |
| `reviews.json` | Per worktree and file: path and a fingerprint (hash) of the content at review time, no content |
| `daemon.sock`, `daemon.lock` | Socket (mode 0600) and lock of the background service; on Windows only the lock, the service listens on a named pipe that only your account and SYSTEM may open |
| `daemon.log` | Start and stop messages of the background service, errors; no terminal output |

In the web view's storage (macOS: `~/Library/WebKit/shell-harbor/`, Linux:
`~/.local/share/dev.shellharbor.app/`, Windows: `%LOCALAPPDATA%\dev.shellharbor.app\`): the
layout (selected worktree, panel sizes, open files) and, to reopen terminals
after a reboot, their folder, project and title.

Terminal output is kept **only in memory** by `harbor-daemon` (at most 4 MiB
per terminal) and is gone when the terminal is closed, the service stops or the
computer restarts. ShellHarbor never writes it to disk.

## Browser tabs

Pages in a browser tab are shown by the system web view (WebKit on macOS, WebKitGTK on Linux,
WebView2 on Windows) and load like in a browser: the site, and whatever it embeds, receives your IP
address and the requests the page makes. Cookies, local storage and cache of these sites are kept
locally in the web view's storage folder listed above and are removed with it (see *Uninstall* in
the [README](../README.md#uninstall)). Pages have no access to the app's commands or your files,
and a tab cannot navigate to the app's own pages.

## Claude Code status (read only)

If the [SessionPulse](https://github.com/TobiasKue/SessionPulse) Claude plugin is installed, the
app reads its status files (`~/Library/Application Support/SessionPulse/sessions/*.json`, on Linux
`~/.local/state/sessionpulse/sessions/*.json`, on Windows `%USERPROFILE%\.sessionpulse\sessions\*.json`, or
`$SESSIONPULSE_DIR`) every 1.5 seconds to show the state of Claude Code sessions in its terminals.
It matches them by process id and never writes, copies or sends them. The files contain no
conversation content (see SessionPulse's privacy page).

## Claude Code subagents (read only)

To list the subagents of a Claude Code session in one of its terminals and show their transcripts,
the app reads Claude Code's own files for that session only:
`~/.claude/projects/<folder>/<session id>/subagents/agent-*.jsonl` and `agent-*.meta.json` (or
under `$CLAUDE_CONFIG_DIR`). It polls the folder every 3 seconds while the terminal is shown in the
sidebar, and an open subagent tab reads new lines of its transcript every second. These files do
contain conversation content (prompts, tool calls and results); the app shows them in the tab,
keeps them in memory only, never writes, copies or sends them, and nothing leaves the machine.
Images or other remote content in the transcript text are not loaded. To reopen open subagent tabs
after a restart, the layout in the web view's storage keeps their session and agent id and
description.

## Codex CLI status

The state of Codex CLI comes from status sequences (OSC 7501) Codex prints into its terminal; the
app reads them like any other terminal output, keeps them in memory and reads nothing from
`~/.codex`.

## What it can access

ShellHarbor runs with your user's rights, like any terminal: shells it starts
can do everything you can. The app itself reads and writes files only inside
the projects you opened, and only when you open, save, stage, discard or
commit. Git operations go through the `git` command with your own
configuration and the repository's own configuration.

Note that this includes settings that run programs: hooks (on commit), `core.fsmonitor` and clean/smudge
filters configured in a repository's `.git/config`. The app runs
`git status` for the worktrees of every expanded project about every 5 seconds, and the file panel
refreshes git information every few seconds while the window has focus. Open only repositories
whose `.git/config` you trust, as you would before running `git status` in them in a terminal.

For "What did this session change?" the app records the state of a worktree when a terminal
opens and when an agent run starts in it: the files are stored as an unreferenced git tree in
that repository's own object store (like `git stash create`, without touching your index), and
only the tree's id is kept in the terminal's in-memory metadata. `git gc` removes these objects
after its usual expiry time.

## Notifications

When a terminal finishes or asks for attention while you look elsewhere, the
app shows a system notification with the terminal's title and its worktree; the
notification stays on your machine. You can turn notifications off in the system
settings (macOS: *System Settings → Notifications → ShellHarbor*).

## Removing all data

See *Uninstall* in the [README](../README.md#uninstall).
