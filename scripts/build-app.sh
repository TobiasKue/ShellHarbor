#!/bin/bash
# Builds ShellHarbor with harbor-daemon bundled next to the app binary:
# macOS ShellHarbor.app, Linux AppImage and deb, Windows NSIS installer and MSI
# (on Windows run from Git Bash).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
TRIPLE=$(rustc -vV | sed -n 's/^host: //p')
EXE=""
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) EXE=".exe" ;; esac
# Licenses of the shipped components: generated here, not committed (needs app/node_modules).
# Windows runners have `python` but no working `python3`.
PYTHON=python3
python3 -c "" 2>/dev/null || PYTHON=python
"$PYTHON" scripts/third-party-notices.py
cargo build --release -p harbor-daemon
mkdir -p app/src-tauri/binaries
cp "target/release/harbor-daemon$EXE" "app/src-tauri/binaries/harbor-daemon-$TRIPLE$EXE"
cd app
# THIRD_PARTY_NOTICES.md is added here, not in tauri.conf.json: tauri-build requires every
# resource to exist, and dev builds, clippy and tests run without the generated file.
CONFIG='{"bundle":{"externalBin":["binaries/harbor-daemon"],"resources":{"../../LICENSE":"LICENSE","../../EULA.md":"EULA.md","../../THIRD_PARTY_NOTICES.md":"THIRD_PARTY_NOTICES.md"}}}'
if [ -n "$EXE" ]; then
  npx tauri build --bundles nsis,msi --config "$CONFIG"
  echo "Done: $(cd .. && pwd)/target/release/bundle/{nsis,msi}"
elif [ "$(uname -s)" = "Linux" ]; then
  npx tauri build --bundles appimage,deb --config "$CONFIG"
  echo "Done: $(cd .. && pwd)/target/release/bundle/{appimage,deb}"
else
  npx tauri build --config "$CONFIG"
  echo "Done: $(cd .. && pwd)/target/release/bundle/macos/ShellHarbor.app"
fi
