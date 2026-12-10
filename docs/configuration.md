# Configuration

ShellHarbor has no global settings file: layout and preferences are changed in the
app and remembered automatically. A project's review scope and saved commands are kept in
`.shellharbor/project.json` in its repository (see
[architecture](architecture.md#files-in-the-repository-shellharbor)); you may edit that file, the app
picks changes up when its window gets focus. A few things can be adjusted from outside.

## Shell and environment

Terminals start your login shell (`$SHELL -l`, fallback `/bin/zsh`), so your
`.zprofile` and `.zshrc` apply. On Windows they start PowerShell 7 (`pwsh.exe -NoLogo`) if it is
on `PATH`, otherwise Windows PowerShell (`powershell.exe -NoLogo`).

`HARBOR_SHELL` chooses another program on every platform: a name on `PATH` or a full path,
without arguments. On macOS and Linux it is started with `-l` like `$SHELL`; on Windows
PowerShell gets `-NoLogo` and anything else no arguments. Examples:

| Platform | Value | Starts |
|---|---|---|
| Windows | `wsl.exe` | Your default WSL distribution in the worktree folder (`/mnt/c/…`) |
| Windows | `cmd.exe` | Command Prompt |
| macOS, Linux | `/bin/bash` | bash as login shell instead of `$SHELL` |

The daemon reads it when it starts. On Windows set it as a user environment variable
(`setx HARBOR_SHELL wsl.exe`, or *Settings → System → About → Advanced system settings →
Environment Variables*), then run `harbor-daemon stop` (this ends open terminals) and start the
app again.

ShellHarbor sets:

| Variable | Value |
|---|---|
| `TERM` | `xterm-256color` |
| `COLORTERM` | `truecolor` |
| `TERM_PROGRAM` | `ShellHarbor` (use it in your shell config to detect ShellHarbor) |
| `TERM_PROGRAM_VERSION` | version of `harbor-daemon` |
| `LANG` | only if unset: from the macOS region (`AppleLocale`), e.g. `de_DE.UTF-8`; on Linux `C.UTF-8`; not on Windows |

The environment comes from `harbor-daemon`, which keeps running after the app
quits. After changing your shell's environment, new terminals pick it up; if a
variable comes from the environment of the daemon itself, restart it with
`harbor-daemon stop` (this ends all terminals).

### Current directory (OSC 7)

File links in the terminal (`src/main.ts:12`, ⌘-click) resolve relative to the
shell's current directory, which the shell reports with OSC 7
(`ESC ] 7 ; file://host/path BEL`); without it they resolve relative to the
worktree. For zsh, ShellHarbor does this itself: it points `ZDOTDIR` at a small
`.zshenv` (in `shell-integration/zsh` of the state folder)
that restores your own `ZDOTDIR`, sources your `.zshenv` and adds a `precmd`
hook; your `.zprofile` and `.zshrc` load as usual. Other shells need to emit
OSC 7 themselves, e.g. in bash:

```bash
PROMPT_COMMAND='printf "\e]7;file://%s%s\a" "$HOSTNAME" "${PWD// /%20}"'"${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
```

On Windows there is no shell integration; file links resolve relative to the worktree.

## git

On macOS ShellHarbor uses `/opt/homebrew/bin/git`, `/usr/local/bin/git` or
`/usr/bin/git`, the first that exists; on Linux and Windows `git` from `PATH` (on Windows
usually Git for Windows, started without a console window). Your normal git configuration applies.

## Review templates

Templates (.NET, Angular, Node / TypeScript, Rust, Python, CI and
infrastructure) and their patterns are defined in
[`app/src/lib/review.ts`](../app/src/lib/review.ts). Pattern rules:

* `dir/`: a folder relative to the project root with everything below it
* `name`, `*.ext`: no slash, matches a file name or a folder name at any depth
* `a/*/b.json`, `src/**/*.sql`: with a slash, matched against the whole path;
  `*` stays within one folder, `**` spans folders

## Claude Code status

Shown automatically when the SessionPulse Claude plugin is installed
(`claude plugin install sessionpulse@sessionpulse`). The app finds its status
files in `~/Library/Application Support/SessionPulse` (Linux:
`$XDG_STATE_HOME/sessionpulse`, default `~/.local/state/sessionpulse`; Windows:
`%USERPROFILE%\.sessionpulse`), or in `$SESSIONPULSE_DIR`
if that is set when the app starts. A status belongs to a terminal when the
Claude process runs below that terminal's shell.

## Codex CLI status

Needs no setup and leaves `~/.codex` untouched. Codex CLI reports its state to the terminal with
the Program Status Protocol ([OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)):
`idle`, `working` and `blocked` (kind `permission`, `question` or `auth`). ShellHarbor reads these
reports from the terminal output, so they belong to the terminal that printed them; the scrollback
replay restores them after an app restart. Mapping:

| Codex reports | Shown as |
|---|---|
| `working` | working |
| `blocked` (any record, e.g. the update dialog at start) | waiting for permission / has a question / waiting for sign-in |
| `idle` after `working` or `blocked` | done (turn finished), raises a notification when unseen |
| `idle` otherwise | ready |
| `clear` (Codex exits) | no status |

If Codex ends without `clear` (crash, kill), the status disappears once the shell is back in the
foreground. An interrupted turn (Esc) also reports `idle` and therefore shows as done.

The sidebar title is the terminal title without Codex's spinner, by default the project folder.
For the thread title instead, set `tui.terminal_title = ["spinner", "thread-title"]` in your own
`~/.codex/config.toml` (optional). Codex's own terminal notifications (`tui.notifications`) arrive
as a bell and only add the attention marker, which the status raises anyway.

Other programs that report OSC 7501 (with their `app` name) show up the same way.

## Environment variables for development

| Variable | Effect |
|---|---|
| `HARBOR_STATE_DIR` | Folder for state, socket and log instead of `~/Library/Application Support/ShellHarbor` (Linux `~/.local/state/shellharbor`, Windows `%LOCALAPPDATA%\ShellHarbor`); on Windows it also gives the daemon its own pipe name |
| `HARBOR_SOCKET` | Socket path only, on Windows the full pipe name (used by the tests) |
| `HARBOR_SHELL` | Program for new terminals, see [Shell and environment](#shell-and-environment) |

Both apply to the app and the daemon; a daemon started with a different state
folder is a separate instance with its own terminals.
