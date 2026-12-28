// Title bar drawn by the page on Windows, where the native one (white by default) is switched
// off in src-tauri/src/windows.rs. macOS and Linux keep the bar of the system.

import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { findWorktree, useStore } from "./store";
import { t } from "./i18n";
import { IS_WINDOWS } from "./lib/keys";

function useMaximized(): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const win = getCurrentWindow();
    let live = true;
    const read = () =>
      void win.isMaximized().then(
        (m) => live && setMaximized(!!m),
        () => {},
      );
    read();
    const stop = win.onResized(read);
    return () => {
      live = false;
      void stop.then((f) => f());
    };
  }, []);
  return maximized;
}

function WindowButton({
  label,
  path,
  run,
  close,
}: {
  label: string;
  path: string;
  run: () => Promise<void>;
  close?: boolean;
}) {
  return (
    <button
      className={`titlebar-button ${close ? "is-close" : ""}`}
      title={label}
      aria-label={label}
      tabIndex={-1}
      // The keyboard stays where it was, e.g. in the terminal.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => void run().catch(() => {})}
    >
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true">
        <path d={path} />
      </svg>
    </button>
  );
}

function WindowsTitleBar() {
  const maximized = useMaximized();
  const title = useStore((s) => {
    const sel = findWorktree(s.selectedWorktree, s);
    return sel ? [sel.project.name, sel.wt.branch].filter(Boolean).join(" / ") : "";
  });
  const win = getCurrentWindow();
  return (
    // Tauri moves the window on a drag here and maximizes it on a double click.
    <header className="titlebar" data-tauri-drag-region="deep">
      <span className="titlebar-app">ShellHarbor</span>
      <span className="titlebar-title">{title}</span>
      <div className="titlebar-buttons">
        <WindowButton label={t("titlebar.minimize")} path="M0 5.5H10" run={() => win.minimize()} />
        <WindowButton
          label={t(maximized ? "titlebar.restore" : "titlebar.maximize")}
          path={maximized ? "M0.5 2.5H7.5V9.5H0.5ZM2.5 2.5V0.5H9.5V7.5H7.5" : "M0.5 0.5H9.5V9.5H0.5Z"}
          run={() => win.toggleMaximize()}
        />
        {/* Goes through onCloseRequested like the native button: asks about unsaved files. */}
        <WindowButton label={t("common.close")} path="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" run={() => win.close()} close />
      </div>
    </header>
  );
}

export function TitleBar() {
  return IS_WINDOWS ? <WindowsTitleBar /> : null;
}
