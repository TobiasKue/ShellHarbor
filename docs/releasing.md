# Releasing

1. Move the `[Unreleased]` entries in `CHANGELOG.md` under a new version heading.
2. Set the same version in `Cargo.toml` (`workspace.package.version`), `app/package.json` and
   `app/src-tauri/tauri.conf.json`.
3. Commit, tag `vX.Y.Z` and push the tag. The release workflow checks that tag and
   `tauri.conf.json` match, runs CI, builds the app on macOS, Linux and Windows and creates a
   **draft** release with:
   * `ShellHarbor-X.Y.Z-macos-arm64.zip` (macOS, Apple silicon)
   * `ShellHarbor-X.Y.Z-linux-x86_64.AppImage` and `shellharbor_X.Y.Z_amd64.deb` (Linux)
   * `ShellHarbor-X.Y.Z-windows-x64-setup.exe` (NSIS, per user) and `ShellHarbor-X.Y.Z-windows-x64.msi`
   * `THIRD_PARTY_NOTICES.md`
4. Check that all six files are attached, then publish the draft.

The builds are not signed or notarized yet (macOS: ad-hoc signature only): on macOS 15 and later
users click *Open Anyway* under *System Settings → Privacy & Security* after the first attempt (on
macOS 13 and 14 right click → *Open*), on Windows SmartScreen warns on the first start (*More info* → *Run anyway*).
If the daemon protocol changed (`PROTOCOL_VERSION`), say in the release notes that users must stop
the running daemon (`harbor-daemon stop`), which ends their terminals.

## Social preview

`docs/images/social-preview.png` (1280×640) is the image for GitHub (*Settings → Social preview*)
and for links on LinkedIn and elsewhere. It is rendered from `docs/social/social-preview.html`:

```sh
cd docs/social && cp ../../app/src-tauri/icons/icon-source.svg icon.svg
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
  --force-device-scale-factor=1 --window-size=1280,640 \
  --screenshot="$PWD/../images/social-preview.png" "file://$PWD/social-preview.html"
```
