# Security

## Reporting a vulnerability

Please report security issues privately through
[GitHub's private vulnerability reporting](../../security/advisories/new) (*Security → Report a
vulnerability* in this repository), not in a public issue. Include the platform, the ShellHarbor
version and the steps to reproduce. You will get an answer as soon as possible; please give a
reasonable time for a fix before disclosing it.

## What ShellHarbor protects

ShellHarbor has no telemetry, updater or account and talks to no server of its own; the network is
used only where you direct it (browser tabs, remote images in a previewed file, programs in its
terminals), see [docs/privacy.md](docs/privacy.md).

The background service `harbor-daemon` runs with your user's rights and accepts connections only
from your own account:

* **macOS and Linux:** a Unix domain socket `daemon.sock` in the state folder
  (`~/Library/Application Support/ShellHarbor/` on macOS, `$XDG_STATE_HOME/shellharbor/` or
  `~/.local/state/shellharbor/` on Linux). The folder has mode 0700, the socket 0600.
* **Windows:** the named pipe `\\.\pipe\shellharbor-<user>`, created with a DACL that grants access
  only to your account and SYSTEM, and refusing remote (network) clients. State lives in
  `%LOCALAPPDATA%\ShellHarbor\`, protected by your profile's default permissions.

Browser tabs are separate web views without access to the app's commands; the app's own pages
cannot be opened in them.

## Git and untrusted repositories

ShellHarbor runs the `git` command with your configuration and the repository's own `.git/config`,
and it polls `git status` for the worktrees of expanded projects about every 5 seconds. Settings
that run programs, such as `core.fsmonitor`, clean/smudge filters or hooks (on commit), therefore
take effect as they would in a terminal. Open only repositories whose configuration you trust, as
you would before running `git status` in them yourself.

## Relevant reports

For example:

* a way for another user or process to reach the daemon's socket or pipe,
* running commands through the app or the daemon without the user's action, for example from a web
  page in a browser tab, a previewed file or a terminal escape sequence,
* reading terminal output or files outside the opened projects,
* data leaving the machine in a way [docs/privacy.md](docs/privacy.md) does not describe.

Programs you start in a terminal can do everything your account can; that is by design and not a
vulnerability of ShellHarbor.
