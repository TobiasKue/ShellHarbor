# Contributing

Thanks for helping! Issues and pull requests are welcome.

## Before you start

* Read [docs/architecture.md](docs/architecture.md) and [docs/LESSONS.md](docs/LESSONS.md). Most of
  the odd-looking decisions have a reason recorded there.
* For larger changes, open an issue first so we can agree on the approach.

## Development setup

You need Rust (stable), Node.js 24, the platform build tools (Xcode command line tools on macOS,
the WebKitGTK development packages on Linux, the Visual Studio C++ build tools on Windows; see
[Development](README.md#development)) and [gitleaks](https://github.com/gitleaks/gitleaks)
(`brew install gitleaks`, or a release binary on your `PATH`). Enable the secret check
for commits once per clone:

```sh
git config core.hooksPath .githooks
```

```sh
cd app && npm ci && npm run dev
```

`npm run dev:web` serves only the UI with demo data (`app/src/devmock.ts`), which is enough for
most UI work and for screenshots.

During development the app and `harbor-daemon` from `target/debug` share the real state directory.
To keep your own sessions apart, start with `HARBOR_STATE_DIR=/some/folder npm run dev`. After changing
the daemon, stop the running one (`target/debug/harbor-daemon stop`) so the app starts the new build.

## Checks

```sh
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
cargo test
cd app && npm run lint && npm test
```

CI runs the same on macOS, Linux and Windows for every push and pull request, checks that
`python3 scripts/third-party-notices.py` still runs, and scans the whole history with gitleaks.
`THIRD_PARTY_NOTICES.md` is generated (by `npm run build`, i.e. `scripts/build-app.sh`) and
ignored by git; do not commit it.

## Guidelines

* **Code, comments, logs and docs are in English.** The user interface is in German and English (`app/src/i18n/`); add every new text to both.
* **Logic gets tests**: protocol and daemon behaviour in Rust (`crates/`), git parsing in
  `app/src-tauri/src/git.rs`, pure UI logic in `app/src/lib/` with Vitest.
* **Daemon protocol changes** bump `PROTOCOL_VERSION` in `crates/harbor-protocol` and are described in
  [docs/architecture.md](docs/architecture.md). A running older daemon keeps the user's terminals,
  so the app must handle it gracefully.
* **Git through the `git` CLI**, not a library, so behaviour matches the user's terminal.
* **No network access of its own** (no telemetry, updater or accounts; opt-in integrations talk only
  to hosts the user configured, from Rust) and nothing from the terminals is stored beyond the in-memory scrollback;
  keep [docs/privacy.md](docs/privacy.md) true when you store anything new.
* Add a line to `CHANGELOG.md` under `[Unreleased]`.

## License

By contributing you agree that your contributions are licensed under the
[MIT License with Commons Clause](LICENSE).
