import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ORPHAN, findWorktree, newSession, useStore } from "./store";
import { Dock } from "./Dock";
import { FolderMenu, useWorktreeRefresh } from "./LeftPanel";
import {
  applyDefaultToAll,
  clearDefault,
  openBrowser,
  resetLayout,
  saveAsDefault,
  toggleTools,
  useLayout,
} from "./layout";
import { ask } from "@tauri-apps/plugin-dialog";
import { allTabs, isTool } from "./lib/layout";
import { t } from "./i18n";
import { keyLabel } from "./lib/keys";

function LayoutMenu({ root }: { root: string }) {
  const [open, setOpen] = useState(false);
  const hasDefault = useLayout((s) => !!s.template);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  const run = (fn: () => void | Promise<void>) => () => {
    setOpen(false);
    void fn();
  };
  return (
    <span className="menu-anchor" onMouseDown={(e) => e.stopPropagation()}>
      <button
        className={`btn-small ${open ? "is-on" : ""}`}
        onClick={() => setOpen(!open)}
        title={t("layout.menuTitle")}
      >
        {t("layout.menu")}
      </button>
      {open && (
        <div className="context-menu menu-down">
          <button onClick={run(() => resetLayout(root))}>
            {hasDefault ? t("layout.resetToDefault") : t("layout.reset")}
          </button>
          <button onClick={run(() => saveAsDefault(root))}>{t("layout.saveDefault")}</button>
          <button
            disabled={!hasDefault}
            onClick={run(async () => {
              const ok = await ask(t("layout.applyAll.message"), {
                title: t("layout.applyAll.title"),
                kind: "warning",
                okLabel: t("layout.applyAll.ok"),
                cancelLabel: t("common.cancel"),
              });
              if (ok) applyDefaultToAll();
            })}
          >
            {t("layout.applyAll")}
          </button>
          <button disabled={!hasDefault} onClick={run(() => clearDefault())}>
            {t("layout.clearDefault")}
          </button>
        </div>
      )}
    </span>
  );
}

export function Workspace() {
  const sel = useStore((s) => s.selectedWorktree);
  const found = useStore(useShallow((s) => findWorktree(s.selectedWorktree, s)));
  const status = useStore((s) => (sel ? s.status[sel] : undefined));
  const toolsShown = useLayout((s) => {
    const n = sel ? s.wt[sel]?.root : undefined;
    return !!n && allTabs(n).some(isTool);
  });
  useWorktreeRefresh(found?.wt);

  if (!sel || (!found && sel !== ORPHAN)) {
    return (
      <main className="workspace workspace-empty">
        <p>{t("workspace.empty")}</p>
      </main>
    );
  }

  return (
    <main className="workspace">
      <header className="ws-head">
        <div className="ws-title">
          {found ? (
            <>
              <span className="ws-project">{found.project.name}</span>
              <span className="ws-sep">/</span>
              <span className="ws-branch">{found.wt.noGit ? t("common.folder") : (found.wt.branch ?? "detached")}</span>
              <span className="ws-path">{found.wt.path}</span>
            </>
          ) : (
            <span className="ws-project">{t("sidebar.otherSessions")}</span>
          )}
        </div>
        {status && (
          <div className="ws-status">
            {status.upstream && (
              <span title="Upstream">
                {status.upstream} ↑{status.ahead} ↓{status.behind}
              </span>
            )}
            <span>{t("workspace.changed", { count: status.changed })}</span>
            <span>{t("workspace.new", { count: status.untracked })}</span>
            {status.conflicted > 0 && (
              <span className="badge-conflict">{t("workspace.conflicts", { count: status.conflicted })}</span>
            )}
          </div>
        )}
        <div className="ws-actions">
          {found && (
            <button
              className={`btn-small ${toolsShown ? "is-on" : ""}`}
              onClick={() => toggleTools(sel)}
              title={t("workspace.toggleTools")}
            >
              {t("workspace.files")}
            </button>
          )}
          <button className="btn-small" onClick={() => openBrowser(sel, "")} title={t("workspace.openBrowserTitle")}>
            + Browser
          </button>
          <LayoutMenu root={sel} />
          {found && (
            <button
              className="btn-small"
              onClick={() => void newSession(found.wt.path, found.project.id)}
              title={keyLabel("⌘T")}
            >
              + Terminal
            </button>
          )}
        </div>
      </header>

      <Dock key={sel} root={sel} wt={found?.wt} />
      <FolderMenu />
    </main>
  );
}
