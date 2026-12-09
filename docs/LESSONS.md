# Lessons learned

Things that cost time once and are easy to get wrong again.

* **zustand v5 selectors must return stable values.** A selector that builds a new array or object
  on every call (`sessionsOf(...)`, `findWorktree(...)`, `?? {}`) makes React re-render forever.
  Use `useShallow` or a shared constant for the empty case.
* **Unix socket paths are limited to about 104 bytes on macOS.** Tests create their sockets under
  `/tmp`, not in the long default temp folder.
* **Apps started from Finder have a minimal environment** (PATH, no LANG). The daemon starts shells
  as login shells and sets `LANG` from `defaults read -g AppleLocale`; git is looked up in
  Homebrew's paths first.
* **The foreground process name** comes from `tcgetpgrp` on the PTY (`process_group_leader`) and
  `proc_name` from libproc; Claude Code shows up as `claude`.
* **Tauri channels send raw bytes** with `InvokeResponseBody::Raw`; on the JS side the message is an
  `ArrayBuffer`. JSON arrays of numbers are much slower.
* **Monaco's language workers** live under `monaco-editor/languages/features/*` in 0.5x; inner
  editors of a diff editor are standalone editors at runtime although typed as `ICodeEditor`.
* **The app menu decides Cmd+Q and Cmd+W.** The default Tauri menu closes the window on ⌘W; the app
  uses its own menu so ⌘W reaches the page, and ⌘Q asks the page before quitting.
* **The browser mock** (`@tauri-apps/api/mocks`) needs `mockWindows("main")` as soon as the page
  uses the window API, and `shouldMockEvents` for `listen`.
* **xterm.js breaks under CSS `zoom`**; for screenshots size the page instead.
* **The web view's storage folder is named after the binary**, not the bundle identifier:
  `~/Library/WebKit/shell-harbor` and `~/Library/Caches/shell-harbor`. Renaming the binary
  starts with empty `localStorage`.
* **HTML5 drag and drop needs `dragDropEnabled: false`** on the Tauri window. Otherwise the native
  file-drop handler swallows the drop events; in a plain browser (the mock) it works either way.
* **Tauri capabilities with `windows: [...]` also cover child webviews of that window** (the ACL
  matches window label *or* webview label). Bind the app's capability with `webviews: ["main"]`
  so browser tabs (`web-<id>`) get nothing. Remote origins never reach app commands anyway, but
  a child navigated to the app's own origin (tauri://, dev URL) would count as local; the
  navigation handler refuses those. wry's navigation handler also runs for subframes, so it must
  allow `about:`, `data:` and `blob:`.
* **Native child webviews swallow the keyboard.** While a browser tab has focus, the main page sees
  no key events; only menu accelerators still work.
* **No Web Inspector for browser tabs (for now).** With the inspector open, a child webview was
  once stretched to the full window width and stayed so (likely WebKit docking it into the
  window's content view). The `devtools` feature is off; debug builds still inspect the main page.
* **Child webviews on macOS 26: add the page's top inset.** The main WKWebView reaches under the
  title bar and insets its viewport (view 900 pt, `innerHeight` 868), so slot rects from
  `getBoundingClientRect` are off by that inset in window coordinates. The UI sends
  `innerHeight` with each rect and the backend adds `view height − innerHeight` to y.
* **A daemon started by the app counts as part of the app for macOS.** `setsid` is not enough:
  quitting via the Dock sent the daemon SIGTERM (sender Dock, seen in `daemon.log`). The app now
  starts it with `posix_spawn` + `POSIX_SPAWN_SETSID` + `responsibility_spawnattrs_setdisclaim`
  (private libSystem symbol, looked up via `dlsym`, plain spawn as fallback), so the daemon is
  its own responsible process. A test checks this via `responsibility_get_pid_responsible_for_pid`.
