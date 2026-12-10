import { useEffect, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { useShallow } from "zustand/react/shallow";
import { api, errorText, type Change, type Entry, type Hit, type ReviewScope, type Worktree } from "./api";
import {
  compareLabel,
  loadDir,
  openChange,
  openFile,
  refreshChanges,
  refreshTree,
  setCompareBase,
  statusColor,
  toggleDir,
  useFiles,
  relOf,
  reviewList,
  setReviewScope,
  setReviewed,
  unreviewedStaged,
} from "./files";
import { parseSince } from "./lib/since";
import { detectTemplates, needsReview, TEMPLATES, togglePattern, toggleTemplate } from "./lib/review";
import { findWorktree, showError, useStore } from "./store";
import type { Tool } from "./layout";
import { t } from "./i18n";
import { appCombo } from "./lib/keys";
import { ReviewComments } from "./ReviewComments";

const NONE: Record<string, boolean> = {};

function TreeNode({ root, entry, depth }: { root: string; entry: Entry; depth: number }) {
  const expanded = useFiles((s) => (s.expanded[root] ?? []).includes(entry.path));
  const children = useFiles((s) => s.dirs[entry.path]);
  const code = useFiles((s) => s.fileStatus[root]?.[entry.path]);
  const dirChanged = useFiles(
    (s) => entry.isDir && Object.keys(s.fileStatus[root] ?? {}).some((p) => p.startsWith(entry.path + "/")),
  );
  const active = useFiles((s) => s.viewer[root]?.active === `file:${entry.path}`);
  const color = statusColor(code) ?? (dirChanged ? "var(--attention)" : undefined);
  const rel = relOf(root, entry.path);
  const scope = useStore((s) => findWorktree(root, s)?.project.review);
  const listed = entry.isDir && !!scope?.patterns.includes(rel + "/");
  // Files with changes in the review scope: open (•) or confirmed (✓).
  const review = useFiles((s) =>
    !entry.isDir && code && needsReview(scope, rel) ? (s.reviewed[root]?.[rel] ? "done" : "open") : null,
  );

  return (
    <>
      <div
        className={`row tree-row ${active ? "is-selected" : ""} ${entry.ignored ? "is-ignored" : ""}`}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={() => (entry.isDir ? toggleDir(root, entry.path) : openFile(root, entry.path))}
        onDoubleClick={() => !entry.isDir && openFile(root, entry.path, undefined, 1, false)}
        onContextMenu={(e) => {
          if (!entry.isDir || !scope) return;
          e.preventDefault();
          useFiles.setState({ menu: { x: e.clientX, y: e.clientY, root, rel } });
        }}
        title={entry.path}
      >
        <span className="chevron">{entry.isDir ? (expanded ? "▾" : "▸") : ""}</span>
        <span className="row-label" style={{ color }}>
          {entry.name}
          {entry.isSymlink && <span className="row-meta"> ↪</span>}
        </span>
        {listed && (
          <span className="scope-mark" title={scope?.mode === "include" ? t("tree.included") : t("tree.excluded")}>
            {scope?.mode === "include" ? "⊕" : "⊘"}
          </span>
        )}
        {review && (
          <span
            className={`review-mark review-${review}`}
            title={review === "done" ? t("tree.reviewed") : t("tree.reviewOpen")}
          >
            {review === "done" ? "✓" : "●"}
          </span>
        )}
        {code && (
          <span className="status-code" style={{ color }}>
            {code === "?" ? "U" : code}
          </span>
        )}
      </div>
      {entry.isDir &&
        expanded &&
        children?.map((c) => <TreeNode key={c.path} root={root} entry={c} depth={depth + 1} />)}
    </>
  );
}

function FileTree({ root }: { root: string }) {
  const entries = useFiles((s) => s.dirs[root]);
  useEffect(() => {
    if (!entries) void loadDir(root);
  }, [root, entries]);
  if (!entries) return <p className="empty-hint">{t("common.loading")}</p>;
  return (
    <div className="tree">
      {entries.map((e) => (
        <TreeNode key={e.path} root={root} entry={e} depth={0} />
      ))}
    </div>
  );
}

const areaLabel = (area: Change["area"]) => t(`changes.area.${area}`);

function ChangeRow({ root, c, mergeBase }: { root: string; c: Change; mergeBase: string | null }) {
  const name = c.rel.split("/").pop();
  const dir = c.rel.slice(0, c.rel.length - (name?.length ?? 0)).replace(/\/$/, "");
  const color = statusColor(c.code);

  const act = async (e: React.MouseEvent, fn: () => Promise<void>) => {
    e.stopPropagation();
    try {
      await fn();
      await refreshChanges(root);
    } catch (err) {
      showError(err);
    }
  };

  return (
    <div
      className="row change-row"
      onClick={() => openChange(root, c, mergeBase)}
      onDoubleClick={() => openChange(root, c, mergeBase, false)}
      title={c.orig ? `${c.orig} → ${c.rel}` : c.rel}
    >
      <span className="status-code" style={{ color }}>
        {c.code === "?" ? "U" : c.code}
      </span>
      <span className="row-label">
        {name} <span className="row-meta">{dir}</span>
      </span>
      <span className="row-actions">
        {(c.area === "unstaged" || c.area === "untracked") && (
          <button
            className="icon-btn"
            title={t("changes.stage")}
            onClick={(e) => void act(e, () => api.gitStage(root, [c.rel]))}
          >
            +
          </button>
        )}
        {c.area === "unstaged" && (
          <button
            className="icon-btn"
            title={t("changes.discard")}
            onClick={(e) =>
              void act(e, async () => {
                const ok = await ask(t("changes.discard.message", { path: c.rel }), {
                  title: t("common.discard"),
                  kind: "warning",
                  okLabel: t("common.discard"),
                  cancelLabel: t("common.cancel"),
                });
                if (ok) await api.gitDiscard(root, [c.rel]);
              })
            }
          >
            ↺
          </button>
        )}
        {c.area === "staged" && (
          <button
            className="icon-btn"
            title={t("changes.unstage")}
            onClick={(e) => void act(e, () => api.gitUnstage(root, [c.rel]))}
          >
            −
          </button>
        )}
      </span>
    </div>
  );
}

function ChangesList({ root, wt }: { root: string; wt: Worktree }) {
  const changes = useFiles((s) => s.changes[root]);
  const base = useFiles((s) => s.compareBase[root] ?? null);
  const mergeBase = useFiles((s) => s.mergeBase[root] ?? null);
  const [branches, setBranches] = useState<string[]>([]);

  useEffect(() => {
    void api
      .listBranches(root)
      .then((b) => setBranches(b.map((x) => x.name).filter((n) => n !== wt.branch)))
      .catch(() => {});
    void refreshChanges(root);
  }, [root, wt.branch]);

  const groups = (["conflict", "staged", "unstaged", "untracked", "base"] as const)
    .map((area) => ({ area, list: (changes ?? []).filter((c) => c.area === area) }))
    .filter((g) => g.list.length);

  return (
    <div className="changes">
      <label className="compare">
        {t("changes.compare")}
        <select value={base ?? ""} onChange={(e) => setCompareBase(root, e.target.value || null)}>
          <option value="">{t("changes.compareWorktree")}</option>
          {parseSince(base) && <option value={base ?? ""}>{compareLabel(base ?? "")}</option>}
          {branches.map((b) => (
            <option key={b} value={b}>
              {t("changes.compareBranch", { branch: b })}
            </option>
          ))}
        </select>
      </label>
      {!base && <CommitBox root={root} staged={(changes ?? []).filter((c) => c.area === "staged").length} />}
      {changes && changes.length === 0 && <p className="empty-hint">{t("changes.none")}</p>}
      {groups.map((g) => (
        <div key={g.area} className="change-group">
          <div className="group-head">
            {areaLabel(g.area)} <span className="row-meta">{g.list.length}</span>
          </div>
          {g.list.map((c) => (
            <ChangeRow key={`${c.area}:${c.rel}`} root={root} c={c} mergeBase={mergeBase} />
          ))}
        </div>
      ))}
    </div>
  );
}

function SearchPane({ root }: { root: string }) {
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!query.trim()) {
      setHits(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      api
        .search(root, query, regex, caseSensitive)
        .then((h) => live && (setHits(h), setError(null)))
        .catch((e) => live && setError(errorText(e)));
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [root, query, regex, caseSensitive]);

  const groups = new Map<string, Hit[]>();
  for (const h of hits ?? []) groups.set(h.rel, [...(groups.get(h.rel) ?? []), h]);

  return (
    <div className="search">
      <div className="search-bar">
        <input
          autoFocus
          placeholder={t("search.placeholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          className={`toggle ${caseSensitive ? "is-on" : ""}`}
          title={t("search.caseSensitive")}
          onClick={() => setCaseSensitive(!caseSensitive)}
        >
          Aa
        </button>
        <button className={`toggle ${regex ? "is-on" : ""}`} title={t("search.regex")} onClick={() => setRegex(!regex)}>
          .*
        </button>
      </div>
      {error && <p className="form-error search-msg">{error}</p>}
      {hits && (
        <p className="search-msg">
          {hits.length === 0
            ? t("search.noHits")
            : t("search.hits", {
                hits: `${hits.length}${hits.length >= 2000 ? "+" : ""}`,
                files: t("common.files", { count: groups.size }),
              })}
        </p>
      )}
      {[...groups.entries()].map(([rel, list]) => (
        <div key={rel} className="hit-group">
          <div className="hit-file" title={rel}>
            {rel.split("/").pop()} <span className="row-meta">{rel.slice(0, rel.lastIndexOf("/"))}</span>
          </div>
          {list.slice(0, 50).map((h) => (
            <div
              key={`${h.line}:${h.column}`}
              className="row hit-row"
              onClick={() => openFile(root, `${root}/${rel}`, h.line, h.column)}
            >
              <span className="hit-line">{h.line}</span>
              <span className="row-label">{h.text.trim()}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function FolderMenu() {
  const menu = useFiles((s) => s.menu);
  const scope = useStore((s) => (menu ? findWorktree(menu.root, s)?.project.review : undefined));
  const project = useStore((s) => (menu ? findWorktree(menu.root, s)?.project : undefined));
  useEffect(() => {
    if (!menu) return;
    const close = () => useFiles.setState({ menu: null });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);
  if (!menu || !scope || !project) return null;
  const listed = scope.patterns.includes(menu.rel + "/");
  const label =
    scope.mode === "include"
      ? listed
        ? t("review.stopIncluding")
        : t("review.include")
      : listed
        ? t("review.stopExcluding")
        : t("review.exclude");
  return (
    <div className="context-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
      <button
        onClick={() => {
          useFiles.setState({ menu: null });
          void setReviewScope(project.id, togglePattern(scope, menu.rel + "/"));
        }}
      >
        {label} <span className="row-meta">{menu.rel}/</span>
      </button>
    </div>
  );
}

function ReviewScopeEditor({ root, projectId, scope }: { root: string; projectId: string; scope: ReviewScope }) {
  const [adding, setAdding] = useState(false);
  const [detected, setDetected] = useState<string[]>([]);
  const dirs = useFiles(
    useShallow((s) =>
      Object.values(s.dirs)
        .flat()
        .filter((e) => e.isDir && e.path.startsWith(root + "/") && !e.ignored)
        .map((e) => relOf(root, e.path) + "/")
        .sort(),
    ),
  );

  useEffect(() => {
    void api
      .allFiles(root)
      .then((files) => setDetected(detectTemplates(files)))
      .catch(() => setDetected([]));
  }, [root]);

  const setMode = async (mode: "include" | "exclude") => {
    if (mode === scope.mode) return;
    if (scope.patterns.length || scope.templates.length) {
      const ok = await ask(t("review.changeScope.message"), {
        title: t("review.changeScope.title"),
        kind: "warning",
        okLabel: t("review.changeScope.ok"),
        cancelLabel: t("common.cancel"),
      });
      if (!ok) return;
    }
    await setReviewScope(projectId, { mode, templates: [], patterns: [] });
  };

  const suggest = detected.filter((id) => !scope.templates.includes(id));
  const hasRules = scope.patterns.length + scope.templates.length > 0;
  // Once set up, the rules fold into one line; the choice is remembered per project.
  const openKey = `harbor.reviewScope.open.${projectId}`;
  const [open, setOpenState] = useState(() => !hasRules || localStorage.getItem(openKey) === "1");
  const setOpen = (v: boolean) => {
    setOpenState(v);
    localStorage.setItem(openKey, v ? "1" : "0");
  };

  if (!open)
    return (
      <div className="review-scope">
        <button className="scope-summary" onClick={() => setOpen(true)} title={t("review.expand")}>
          <span className="scope-caret">▸</span>
          <span className="scope-summary-text">
            {scope.mode === "include" ? t("review.modeInclude") : t("review.modeExclude")}
            {" · "}
            {[
              scope.mode === "include" && scope.templates.length
                ? t("review.templateCount", { count: scope.templates.length })
                : "",
              scope.patterns.length ? t("review.patternCount", { count: scope.patterns.length }) : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <span className="scope-summary-action">{t("review.expand")}</span>
        </button>
      </div>
    );

  return (
    <div className="review-scope">
      {hasRules && (
        <button className="scope-summary scope-collapse" onClick={() => setOpen(false)}>
          <span className="scope-caret">▾</span>
          <span className="scope-summary-text">{t("review.rules")}</span>
          <span className="scope-summary-action">{t("review.collapse")}</span>
        </button>
      )}
      <div className="segmented">
        <button className={scope.mode === "include" ? "is-on" : ""} onClick={() => void setMode("include")}>
          {t("review.modeInclude")}
        </button>
        <button className={scope.mode === "exclude" ? "is-on" : ""} onClick={() => void setMode("exclude")}>
          {t("review.modeExclude")}
        </button>
      </div>

      {scope.mode === "include" && (
        <div className="templates">
          <div className="scope-label">{t("review.templates")}</div>
          {TEMPLATES.map((tpl) => (
            <label key={tpl.id} className="template" title={tpl.patterns.join("  ")}>
              <input
                type="checkbox"
                checked={scope.templates.includes(tpl.id)}
                onChange={() => void setReviewScope(projectId, toggleTemplate(scope, tpl.id))}
              />
              {tpl.label}
              {detected.includes(tpl.id) && <span className="row-meta">{t("review.detected")}</span>}
            </label>
          ))}
          {suggest.length > 0 && (
            <button
              className="btn-small"
              onClick={() => void setReviewScope(projectId, { ...scope, templates: [...scope.templates, ...suggest] })}
            >
              {t("review.adoptDetected", {
                list: suggest.map((id) => TEMPLATES.find((tpl) => tpl.id === id)?.label).join(", "),
              })}
            </button>
          )}
        </div>
      )}

      <div className="scope-label">
        {scope.mode === "include" ? t("review.ownPatterns") : t("review.excludedPatterns")}
      </div>
      <div className="chips">
        {scope.patterns.map((f) => (
          <span key={f} className="chip">
            {f}
            <button onClick={() => void setReviewScope(projectId, togglePattern(scope, f))} title={t("common.remove")}>
              ×
            </button>
          </span>
        ))}
        {adding ? (
          <input
            className="chip-input"
            autoFocus
            list="review-dirs"
            placeholder={t("review.patternPlaceholder")}
            onBlur={() => setAdding(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setAdding(false);
              if (e.key === "Enter") {
                const v = e.currentTarget.value.trim();
                setAdding(false);
                if (v && !scope.patterns.includes(v)) void setReviewScope(projectId, togglePattern(scope, v));
              }
            }}
          />
        ) : (
          <button className="chip chip-add" onClick={() => setAdding(true)}>
            {t("review.addPattern")}
          </button>
        )}
        <datalist id="review-dirs">
          {dirs.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </div>
      <p className="review-hint">
        {!hasRules ? t("review.hintAll") : scope.mode === "include" ? t("review.hintInclude") : t("review.hintExclude")}{" "}
        {t("review.hintPatterns")}
      </p>
    </div>
  );
}

function ReviewPane({ root }: { root: string }) {
  const project = useStore((s) => findWorktree(root, s)?.project);
  const list = useFiles(useShallow((s) => reviewList(root, s)));
  const reviewed = useFiles((s) => s.reviewed[root] ?? NONE);
  const mergeBase = useFiles((s) => s.mergeBase[root] ?? null);
  if (!project) return null;
  const open = list.filter((c) => !reviewed[c.rel]);
  const done = list.filter((c) => reviewed[c.rel]);

  const row = (c: Change, isDone: boolean) => {
    const name = c.rel.split("/").pop();
    return (
      <div
        key={c.rel}
        className="row change-row"
        onClick={() => openChange(root, c, mergeBase)}
        onDoubleClick={() => openChange(root, c, mergeBase, false)}
        title={c.rel}
      >
        <input
          type="checkbox"
          className="review-check"
          checked={isDone}
          title={isDone ? t("review.unmarkReviewed") : t("review.markReviewed")}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => void setReviewed(root, [c.rel], e.target.checked)}
        />
        <span className="status-code" style={{ color: statusColor(c.code) }}>
          {c.code === "?" ? "U" : c.code}
        </span>
        <span className="row-label">
          {name}{" "}
          <span className="row-meta">{c.rel.slice(0, c.rel.length - (name?.length ?? 0)).replace(/\/$/, "")}</span>
        </span>
      </div>
    );
  };

  return (
    <div className="review">
      <ReviewScopeEditor root={root} projectId={project.id} scope={project.review} />
      <ReviewComments root={root} />
      {list.length === 0 && <p className="empty-hint">{t("review.nothing")}</p>}
      {open.length > 0 && (
        <div className="change-group">
          <div className="group-head">
            {t("review.open")} <span className="row-meta">{open.length}</span>
          </div>
          {open.map((c) => row(c, false))}
        </div>
      )}
      {done.length > 0 && (
        <div className="change-group">
          <div className="group-head">
            {t("review.done")} <span className="row-meta">{done.length}</span>
          </div>
          {done.map((c) => row(c, true))}
        </div>
      )}
    </div>
  );
}

function CommitBox({ root, staged }: { root: string; staged: number }) {
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const commit = async () => {
    if (!msg.trim() || staged === 0) return;
    const open = unreviewedStaged(root);
    if (open.length) {
      const list =
        open.slice(0, 8).join("\n") + (open.length > 8 ? "\n" + t("commit.more", { count: open.length - 8 }) : "");
      const ok = await ask(t("commit.unreviewed.message", { count: open.length, list }), {
        title: t("commit.unreviewed.title"),
        kind: "warning",
        okLabel: t("commit.anyway"),
        cancelLabel: t("common.cancel"),
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await api.gitCommit(root, msg);
      setMsg("");
      await refreshChanges(root);
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="commit-box">
      <textarea
        placeholder={t("commit.placeholder")}
        value={msg}
        rows={2}
        onChange={(e) => setMsg(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && appCombo(e.nativeEvent) && (e.preventDefault(), void commit())}
      />
      <button className="primary" disabled={busy || !msg.trim() || staged === 0} onClick={() => void commit()}>
        Commit{staged > 0 ? ` (${staged})` : ""}
      </button>
    </div>
  );
}

/** Keeps tree and git state of the shown worktree fresh. */
export function useWorktreeRefresh(wt: Worktree | undefined) {
  const root = wt?.path;
  const noGit = !!wt?.noGit;
  useEffect(() => {
    if (!root) return;
    void refreshTree(root, !noGit);
    const timer = window.setInterval(() => document.hasFocus() && void refreshTree(root, !noGit), 3000);
    const onFocus = () => void refreshTree(root, !noGit);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [root, noGit]);
}

export const toolLabel = (tool: Tool) => t(`tool.${tool}`);

/** Count badge for a tool tab. */
export function ToolBadge({ root, tool }: { root: string; tool: Tool }) {
  const counts = useFiles(
    useShallow((s) => {
      const list = s.changes[root] ?? [];
      const reviewed = s.reviewed[root] ?? {};
      return {
        n: new Set(list.map((c) => c.rel)).size,
        conflicts: list.some((c) => c.area === "conflict"),
        openReviews: tool === "review" ? reviewList(root, s).filter((c) => !reviewed[c.rel]).length : 0,
      };
    }),
  );
  if (tool === "changes" && counts.n > 0)
    return <span className={`count ${counts.conflicts ? "count-conflict" : ""}`}>{counts.n}</span>;
  if (tool === "review" && counts.openReviews > 0)
    return <span className="count count-review">{counts.openReviews}</span>;
  return null;
}

export function ToolView({ wt, tool }: { wt: Worktree; tool: Tool }) {
  const root = wt.path;
  return (
    <section className="left-panel">
      <div className="panel-scroll">
        {tool === "files" ? (
          <FileTree root={root} />
        ) : tool === "changes" ? (
          <ChangesList root={root} wt={wt} />
        ) : tool === "review" ? (
          <ReviewPane root={root} />
        ) : (
          <SearchPane root={root} />
        )}
      </div>
    </section>
  );
}
