# ShellHarbor End User License Agreement

This agreement is between you and Tobias Küpers ("the developer") and covers
ShellHarbor, including its background service `harbor-daemon`, in every form
you get it (GitHub release or built from source). If this agreement and the
[LICENSE](LICENSE) ever conflict, the LICENSE prevails.

1. **License.** You may use ShellHarbor free of charge, privately and
   commercially, on as many devices as you like. Copying, changing and sharing
   it is governed by the [LICENSE](LICENSE) (MIT with Commons Clause): you may
   not sell ShellHarbor, or a product or service whose value comes
   substantially from it. The open-source components it includes are listed
   with their licenses in `THIRD_PARTY_NOTICES.md`, which ships with every
   ShellHarbor bundle and is attached to every GitHub release.
2. **Price.** ShellHarbor is free. There are no purchases, subscriptions or
   ads.
3. **Data.** ShellHarbor collects no personal data and has no telemetry, updater
   or account. It opens network connections only where you direct it: pages you
   open in browser tabs, `https://` images referenced by files you preview,
   loopback checks for dev servers printed in your terminals, and the Gitea hosts
   and Jira Cloud sites you add under *Integrations* (pull requests, CI, review
   comments, pushing and creating a pull request after you confirm; tickets and
   their status). Access tokens for these are kept in your system's credential
   store, never in a file. The ticket automation, and saved commands that come
   with a repository, run commands or agents only after you have trusted the
   project's recipe or command on this machine in a dialog that shows it in
   full. The `shellharbor://open` link, which any app or web site can call, only
   selects a terminal to show; its parameters are checked strictly. ShellHarbor
   stores its settings, the list of opened projects and review states locally,
   and project settings in a `.shellharbor/` folder of your repositories; the
   folders per platform and everything it reads are described in
   [docs/privacy.md](docs/privacy.md). Programs you start in its terminals, and
   git, behave as they would in any other terminal.
4. **Third parties.** ShellHarbor works with tools and services such as Claude
   Code (Anthropic), Codex (OpenAI), git, Gitea and Jira (Atlassian). Their own
   terms apply to them. ShellHarbor is not affiliated with or endorsed by
   Anthropic, OpenAI, Apple, Microsoft, GitHub, Atlassian, the Gitea project or
   the makers of the tools you run in it.
5. **No warranty.** ShellHarbor is provided "as is", without warranty of any
   kind. It runs commands, changes files and performs git operations (such as
   discard, commit or removing worktrees) on your instruction; you are
   responsible for what you run and confirm.
6. **Liability.** To the extent permitted by law, the developer is not liable
   for any damages arising from the use of ShellHarbor. Liability for intent
   and gross negligence, and mandatory statutory liability, remain unaffected.
7. **Support.** Questions and bug reports go to the
   [GitHub issues](https://github.com/TobiasKue/ShellHarbor/issues). There is
   no guaranteed response time.
