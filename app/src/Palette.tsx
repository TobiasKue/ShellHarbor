import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { openFile } from "./files";
import { openBrowser, resetLayout, saveAsDefault, showTool, toggleDocs, toggleTools, TOOLS } from "./layout";
import { toolLabel } from "./LeftPanel";
import { t } from "./i18n";
import { keyLabel } from "./lib/keys";
import { fuzzyFilter } from "./lib/fuzzy";
import { removeProject } from "./Sidebar";
import { native, newWindow } from "./windows";
import { liveServers, openDevServer, useDevServers } from "./devservers";
import { devUrlLabel } from "./lib/devserver";
import { canShowChanges, showSessionChanges } from "./sessionChanges";
import { useForge } from "./integrations";
import { canCreatePr } from "./lib/pullRequest";
import { jiraReady } from "./jira";
import { openAutomationDialog } from "./automation";
import { openTicketWorktree } from "./TicketWorktreeDialog";
import {
  activateSession,
  allWorktrees,
  findWorktree,
  jumpToNextAttention,
  newSession,
  runSavedCommand,
  selectWorktree,
  sessionLabel,
  showError,
  useStore,
} from "./store";

export type PaletteMode = "files" | "goto";

interface Item {
  id: string;
  label: string;
  detail?: string;
  hint?: string;
  run: () => void;
}

function gotoItems(): Item[] {
  const s = useStore.getState();
  const items: Item[] = [];
  const sel = findWorktree(s.selectedWorktree);
  if (sel) {
    // Saved commands first: they are what one opens the palette for.
    (sel.project.commands ?? []).forEach((cmd, n) =>
      items.push({
        id: `run:${n}`,
        label: t("palette.runCommand", { name: cmd.name }),
        detail: cmd.command,
        run: () => void runSavedCommand(sel.wt.path, cmd),
      }),
    );
    items.push({
      id: "cmd:term",
      label: t("palette.newTerminal"),
      detail: sel.wt.branch ?? sel.wt.path,
      hint: keyLabel("⌘T"),
      run: () => void newSession(sel.wt.path, sel.project.id),
    });
    if (!sel.wt.noGit)
      items.push({
        id: "cmd:wt",
        label: t("palette.newWorktree"),
        detail: sel.project.name,
        hint: keyLabel("⌘N"),
        run: () => useStore.setState({ showNewWorktree: sel.project.id }),
      });
  }
  items.push({
    id: "cmd:next-waiting",
    label: t("palette.nextWaiting"),
    hint: keyLabel("⌘J"),
    run: jumpToNextAttention,
  });
  if (native)
    items.push({
      id: "cmd:window",
      label: t("palette.newWindow"),
      hint: "⌘⇧N",
      run: () => newWindow(showError),
    });
  items.push({
    id: "cmd:proj",
    label: t("palette.openProject"),
    hint: keyLabel("⌘O"),
    run: () => document.getElementById("add-project")?.click(),
  });
  const focused = sel ? s.sessions[s.activeSession[sel.wt.path]] : undefined;
  if (focused && canShowChanges(focused))
    items.push({
      id: "cmd:session-changes",
      label: t("since.show"),
      detail: sessionLabel(focused, s),
      run: () => void showSessionChanges(focused.id),
    });
  if (sel && !sel.wt.noGit)
    items.push({
      id: "cmd:cleanup",
      label: t("cleanup.menu"),
      detail: sel.project.name,
      run: () => useStore.setState({ showCleanup: sel.project.id }),
    });
  if (sel?.wt.branch && canCreatePr(useForge.getState().info[sel.wt.path]))
    items.push({
      id: "cmd:create-pr",
      label: t("pr.menu"),
      detail: `${sel.project.name} / ${sel.wt.branch}`,
      run: () => useStore.setState({ showCreatePr: sel.wt.path }),
    });
  if (sel && !sel.wt.noGit && jiraReady())
    items.push({
      id: "cmd:jira-worktree",
      label: t("jira.newWorktree"),
      detail: sel.project.name,
      run: () => openTicketWorktree(sel.project.id),
    });
  if (sel && !sel.wt.noGit)
    items.push({
      id: "cmd:automation",
      label: t("auto.menu"),
      detail: sel.project.name,
      run: () => openAutomationDialog(sel.project.path),
    });
  items.push({
    id: "cmd:integrations",
    label: t("integrations.menu"),
    run: () => useStore.setState({ showIntegrations: true }),
  });
  if (sel)
    items.push({
      id: "cmd:close-project",
      label: t("palette.closeProject"),
      detail: sel.project.name,
      run: () => void removeProject(sel.project),
    });
  if (sel)
    items.push({
      id: "cmd:commands",
      label: t("palette.manageCommands"),
      detail: sel.project.name,
      run: () => useStore.setState({ showCommands: sel.project.id }),
    });
  const root = s.selectedWorktree;
  if (sel && root) {
    items.push({ id: "cmd:left", label: t("palette.toggleTools"), hint: keyLabel("⌘B"), run: () => toggleTools(root) });
    items.push({ id: "cmd:right", label: t("palette.toggleDocs"), hint: keyLabel("⌘E"), run: () => toggleDocs(root) });
    for (const tool of sel.wt.noGit ? (["files"] as const) : TOOLS)
      items.push({
        id: `cmd:tool:${tool}`,
        label: t("palette.showTool", { tool: toolLabel(tool) }),
        run: () => showTool(root, tool),
      });
  }
  if (root) {
    items.push({ id: "cmd:browser", label: t("palette.openBrowser"), run: () => openBrowser(root, "") });
    items.push({ id: "cmd:reset", label: t("layout.reset"), run: () => resetLayout(root) });
    items.push({ id: "cmd:default", label: t("palette.saveLayoutDefault"), run: () => saveAsDefault(root) });
  }
  // Running dev servers: which port belongs to which worktree.
  const dev = useDevServers.getState();
  for (const x of Object.values(s.sessions)) {
    const wt = findWorktree(x.meta?.worktreePath ?? null);
    for (const d of liveServers(x.id, dev))
      items.push({
        id: `dev:${x.id}:${d.port}`,
        label: t("palette.devServer", { url: devUrlLabel(d.url) }),
        detail: `${wt ? `${wt.project.name} / ${wt.wt.noGit ? t("common.folder") : (wt.wt.branch ?? "")}` : x.cwd} · ${sessionLabel(x, s)}`,
        run: () => openDevServer(x.id, d.url),
      });
  }
  for (const { project, wt } of allWorktrees(s)) {
    items.push({
      id: `wt:${wt.path}`,
      label: `${project.name} / ${wt.noGit ? t("common.folder") : (wt.branch ?? "detached")}`,
      detail: wt.path,
      run: () => selectWorktree(wt.path),
    });
  }
  for (const x of Object.values(s.sessions)) {
    const wt = findWorktree(x.meta?.worktreePath ?? null);
    items.push({
      id: `s:${x.id}`,
      label: `▸ ${sessionLabel(x, s)}`,
      detail: wt ? `${wt.project.name} / ${wt.wt.branch ?? ""}` : x.cwd,
      hint: x.alive ? (x.foreground ?? "") : t("common.exited"),
      run: () => activateSession(x.id),
    });
  }
  return items;
}

export function Palette({ mode, onClose }: { mode: PaletteMode; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [files, setFiles] = useState<string[] | null>(null);
  const root = useStore((s) => s.selectedWorktree);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode !== "files" || !root || !findWorktree(root)) return;
    void api
      .allFiles(root)
      .then(setFiles)
      .catch((e) => {
        showError(e);
        onClose();
      });
  }, [mode, root, onClose]);

  const all: Item[] = useMemo(() => {
    if (mode === "goto") return gotoItems();
    return (files ?? []).map((rel) => {
      const cut = rel.lastIndexOf("/");
      return {
        id: rel,
        label: rel.slice(cut + 1),
        detail: cut > 0 ? rel.slice(0, cut) : "",
        run: () => root && openFile(root, `${root}/${rel}`),
      };
    });
  }, [mode, files, root]);

  const shown = useMemo(
    () => fuzzyFilter(all, query, (i) => (mode === "files" ? i.id : `${i.label} ${i.detail ?? ""}`), 80),
    [all, query, mode],
  );

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (i: Item | undefined) => {
    if (!i) return;
    onClose();
    i.run();
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={query}
          placeholder={mode === "files" ? t("palette.searchFile") : t("palette.searchGoto")}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setIndex((i) => Math.min(i + 1, shown.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setIndex((i) => Math.max(i - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), choose(shown[index]));
            else if (e.key === "Escape") (e.preventDefault(), onClose());
          }}
        />
        <div className="palette-list" ref={listRef}>
          {mode === "files" && !files && <div className="palette-empty">{t("palette.loadingFiles")}</div>}
          {shown.map((i, n) => (
            <div
              key={i.id}
              className={`palette-item ${n === index ? "is-active" : ""}`}
              onMouseMove={() => setIndex(n)}
              onClick={() => choose(i)}
            >
              <span className="palette-label">{i.label}</span>
              {i.detail && <span className="palette-detail">{i.detail}</span>}
              {i.hint && <span className="palette-hint">{i.hint}</span>}
            </div>
          ))}
          {shown.length === 0 && (files || mode === "goto") && (
            <div className="palette-empty">{t("palette.nothingFound")}</div>
          )}
        </div>
      </div>
    </div>
  );
}
