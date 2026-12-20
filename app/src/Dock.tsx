// The dock: splits of tab groups holding terminals, tools, docs and browsers.
// Tabs are moved with HTML5 drag & drop on their headers.

import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ask } from "@tauri-apps/plugin-dialog";
import type { SessionInfo, Worktree } from "./api";
import {
  activateSession,
  minimizeSession,
  closeSession,
  findWorktree,
  newSession,
  renameSession,
  restartSession,
  runsProgram,
  sessionDot,
  sessionLabel,
  sessionsOf,
  useStore,
} from "./store";
import { focusTerminal, getTerm } from "./terminals";
import { monaco } from "./monaco";
import { pinItem, useFiles, type ViewerItem } from "./files";
import { DocView, closeWithCheck, docLabel } from "./Viewer";
import { toolLabel, ToolBadge, ToolView } from "./LeftPanel";
import { t } from "./i18n";
import { keyLabel } from "./lib/keys";
import { WebPanel, useWebTitle } from "./Web";
import { Elsewhere } from "./Elsewhere";
import { SubTabLabel, SubagentPanel } from "./SubagentView";
import { useOwnsTab } from "./windows";
import { openSessionMenu } from "./sessionChanges";
import {
  activateTab,
  ensureLayout,
  focusGroup,
  moveTab,
  removeTab,
  setGroupMode,
  setSizes,
  useLayout,
  type Tool,
} from "./layout";
import { dropZone, isTerm, type Edge, type Group, type LNode, type Split } from "./lib/layout";

export async function confirmClose(x: SessionInfo) {
  if (runsProgram(x)) {
    const ok = await ask(t("term.close.message", { name: sessionLabel(x), program: x.foreground ?? "" }), {
      title: t("term.close.title"),
      kind: "warning",
      okLabel: t("common.close"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
  }
  await closeSession(x.id);
}

const findItem = (root: string, key: string) => useFiles.getState().viewer[root]?.items.find((i) => i.key === key);

/** Closes any kind of tab: terminals and docs with their checks. */
export async function closeTab(root: string, tab: string) {
  if (isTerm(tab)) {
    const x = useStore.getState().sessions[Number(tab.slice(5))];
    if (x) await confirmClose(x);
  } else if (tab.startsWith("doc:")) {
    const item = findItem(root, tab.slice(4));
    if (item) await closeWithCheck(root, item);
  } else removeTab(root, tab);
}

// ---------- terminals ----------

const SEARCH_DECO = {
  matchBackground: "#5a4a20",
  activeMatchBackground: "#2d4a66",
  matchOverviewRuler: "#ffcc66",
  activeMatchColorOverviewRuler: "#7cc4ff",
};

function TermSearch({ id }: { id: number }) {
  const [q, setQ] = useState("");
  const [result, setResult] = useState("");
  useEffect(() => {
    const h = getTerm(id);
    const sub = h.search.onDidChangeResults((r) =>
      setResult(r.resultCount ? `${r.resultIndex + 1}/${r.resultCount}` : q ? "0" : ""),
    );
    return () => sub.dispose();
  }, [id, q]);
  const close = () => {
    const h = getTerm(id);
    h.search.clearDecorations();
    useStore.setState({ termSearch: null });
    h.term.focus();
  };
  const find = (back: boolean) => {
    const h = getTerm(id);
    const opts = { decorations: SEARCH_DECO, incremental: !back };
    if (back) h.search.findPrevious(q, opts);
    else h.search.findNext(q, opts);
  };
  return (
    <div className="term-search" onMouseDown={(e) => e.stopPropagation()}>
      <input
        autoFocus
        placeholder={t("term.search")}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          getTerm(id).search.findNext(e.target.value, { decorations: SEARCH_DECO, incremental: true });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.preventDefault(), find(e.shiftKey));
          if (e.key === "Escape") (e.preventDefault(), close());
        }}
      />
      <span className="term-search-count">{result}</span>
      <button onClick={() => find(true)}>↑</button>
      <button onClick={() => find(false)}>↓</button>
      <button onClick={close}>×</button>
    </div>
  );
}

/** A terminal, or a hint while another window shows it (no input or resizes from two windows). */
function TerminalView({ x, focused }: { x: SessionInfo; focused: boolean }) {
  const mine = useOwnsTab(`term:${x.id}`);
  return mine ? <OwnTerminal x={x} focused={focused} /> : <Elsewhere tabKey={`term:${x.id}`} />;
}

function OwnTerminal({ x, focused }: { x: SessionInfo; focused: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current!;
    const h = getTerm(x.id);
    h.show(el);
    const ro = new ResizeObserver(() => h.refit());
    ro.observe(el);
    return () => {
      ro.disconnect();
      h.hide();
    };
  }, [x.id]);

  useEffect(() => {
    if (focused) getTerm(x.id).term.focus();
  }, [focused, x.id]);
  const searching = useStore((s) => s.termSearch === x.id);

  return (
    <div className="term-wrap" onMouseDown={() => activateSession(x.id)}>
      <div className="term-container" ref={ref} />
      {searching && <TermSearch id={x.id} />}
      {!x.alive && (
        <div className="term-exited">
          <span>{x.exit_code !== null ? t("term.exitedCode", { code: x.exit_code }) : t("term.exited")}</span>
          <button onClick={() => void restartSession(x.id)}>{t("term.restart")}</button>
          <button onClick={() => void closeSession(x.id)}>{t("common.close")}</button>
        </div>
      )}
    </div>
  );
}

function TermPane({ root, id }: { root: string; id: number }) {
  const x = useStore((s) => s.sessions[id]);
  const focused = useStore((s) => s.activeSession[root] === id);
  return x ? <TerminalView key={id} x={x} focused={focused} /> : null;
}

/** "–": hides the terminal, which keeps running and opens again from the sidebar. */
function MinimizeButton({ id }: { id: number }) {
  return (
    <button
      className="tab-close tab-minimize"
      title={t("term.minimizeHint")}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => (e.stopPropagation(), minimizeSession(id))}
    >
      –
    </button>
  );
}

function GridCell({ root, id }: { root: string; id: number }) {
  const x = useStore((s) => s.sessions[id]);
  const active = useStore((s) => s.activeSession[root] === id);
  const label = useStore((s) => (x ? sessionLabel(x, s) : ""));
  const dot = useStore(useShallow((s) => (x ? sessionDot(x, s) : { kind: "idle", title: "" })));
  if (!x) return null;
  return (
    <div className={`grid-cell ${active ? "is-active" : ""}`}>
      <div className="grid-cell-head" onMouseDown={() => activateSession(x.id)}>
        <span className={`dot dot-${dot.kind}`} />
        <span className="tab-label">{label}</span>
        <MinimizeButton id={x.id} />
        <button className="tab-close" onClick={() => void confirmClose(x)}>
          ×
        </button>
      </div>
      <TerminalView x={x} focused={active} />
    </div>
  );
}

// ---------- tab headers ----------

function TermTabLabel({ root, id }: { root: string; id: number }) {
  const x = useStore((s) => s.sessions[id]);
  const label = useStore((s) => (x ? sessionLabel(x, s) : `Terminal ${id}`));
  const dot = useStore(useShallow((s) => (x ? sessionDot(x, s) : { kind: "exited", title: "" })));
  const index = useStore((s) => sessionsOf(root, s).findIndex((y) => y.id === id));
  const [editing, setEditing] = useState(false);
  return (
    <span
      className="tab-inner"
      onDoubleClick={() => setEditing(true)}
      title={
        x
          ? `${dot.title} · ${x.cwd}${x.foreground ? ` · ${x.foreground}` : ""} · ${keyLabel(`⌘${index + 1}`)}`
          : undefined
      }
    >
      <span className={`dot dot-${dot.kind}`} />
      {editing ? (
        <input
          className="tab-edit"
          autoFocus
          defaultValue={x?.meta?.title ?? ""}
          placeholder={label}
          onMouseDown={(e) => e.stopPropagation()}
          onBlur={(e) => {
            setEditing(false);
            void renameSession(id, e.currentTarget.value.trim());
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") setEditing(false);
          }}
        />
      ) : (
        <span className="tab-label">{label}</span>
      )}
    </span>
  );
}

function DocTabLabel({ root, docKey }: { root: string; docKey: string }) {
  const item = useFiles((s) => s.viewer[root]?.items.find((i) => i.key === docKey));
  if (!item) return <span className="tab-label">…</span>;
  const { label, title } = docLabel(item);
  return (
    <span
      className={`tab-label ${item.preview ? "is-preview" : ""}`}
      title={item.preview ? `${title}\n${t("tabs.previewHint")}` : title}
      onDoubleClick={() => pinItem(root, docKey)}
    >
      {label}
    </span>
  );
}

function WebTabLabel({ id }: { id: string }) {
  const title = useWebTitle(id);
  return (
    <span className="tab-label" title={title}>
      🌐 {title}
    </span>
  );
}

function TabLabel({ root, tab }: { root: string; tab: string }) {
  const [kind, rest] = [tab.slice(0, tab.indexOf(":")), tab.slice(tab.indexOf(":") + 1)];
  if (kind === "term") return <TermTabLabel root={root} id={Number(rest)} />;
  if (kind === "doc") return <DocTabLabel root={root} docKey={rest} />;
  if (kind === "web") return <WebTabLabel id={rest} />;
  if (kind === "sub") return <SubTabLabel tab={tab} />;
  return (
    <span className="tab-label tool-tab" title={toolLabel(rest as Tool)}>
      <span className="tool-icon">{TOOL_ICON[rest as Tool]}</span>
      <span className="tool-name">{toolLabel(rest as Tool)}</span>
      <ToolBadge root={root} tool={rest as Tool} />
    </span>
  );
}

const TOOL_ICON: Record<Tool, string> = { files: "☰", changes: "±", review: "✓", search: "⌕" };

/** The dragged tab, set synchronously (the store update follows a tick later). */
let current: { root: string; tab: string } | null = null;

function startDrag(e: React.DragEvent, root: string, tab: string) {
  current = { root, tab };
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", tab);
  document.body.classList.add("is-dragging");
  // Changing the DOM inside dragstart cancels the drag in some engines.
  window.setTimeout(() => useLayout.setState({ dragging: { root, tab } }), 0);
}

function endDrag() {
  current = null;
  document.body.classList.remove("is-dragging");
  useLayout.setState({ dragging: null });
}

/** Puts the keyboard on a tab's content after a click on its header, so typing goes straight there. */
function focusTabContent(group: HTMLElement | null, tab: string) {
  if (isTerm(tab)) return focusTerminal(Number(tab.slice(5)));
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const body = group?.querySelector<HTMLElement>(":scope > .dock-body");
      if (!body) return;
      // The visible editor; in a diff the modified side, which Monaco creates last.
      const ed = monaco.editor
        .getEditors()
        .filter((x) => body.contains(x.getContainerDomNode()) && x.getContainerDomNode().offsetParent !== null)
        .at(-1);
      if (ed) return ed.focus();
      body
        .querySelector<HTMLElement>("input:not([type=hidden]), textarea, select, [tabindex]:not([tabindex='-1'])")
        ?.focus();
    }),
  );
}

function TabHead({
  root,
  tab,
  active,
  dropBefore,
}: {
  root: string;
  tab: string;
  active: boolean;
  dropBefore: boolean;
}) {
  const dirty = useFiles((s) => tab.startsWith("doc:") && !!s.dirty[tab.slice(4)]);
  return (
    <div
      className={`tab ${active ? "is-active" : ""} ${dropBefore ? "drop-before" : ""}`}
      draggable
      onDragStart={(e) => startDrag(e, root, tab)}
      onDragEnd={endDrag}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        activateTab(root, tab);
        focusTabContent(e.currentTarget.closest<HTMLElement>(".dock-group"), tab);
      }}
      onAuxClick={(e) => e.button === 1 && void closeTab(root, tab)}
      onContextMenu={(e) => isTerm(tab) && openSessionMenu(e, Number(tab.slice(5)))}
    >
      <TabLabel root={root} tab={tab} />
      {isTerm(tab) && <MinimizeButton id={Number(tab.slice(5))} />}
      <button
        className={`tab-close ${dirty ? "is-dirty" : ""}`}
        title={t("dock.closeTab")}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => void closeTab(root, tab)}
      >
        {dirty ? "●" : "×"}
      </button>
    </div>
  );
}

// ---------- groups and splits ----------

function DocPane({ root, docKey }: { root: string; docKey: string }) {
  const item: ViewerItem | undefined = useFiles((s) => s.viewer[root]?.items.find((i) => i.key === docKey));
  return item ? <DocView root={root} item={item} /> : null;
}

function Content({ root, wt, group }: { root: string; wt?: Worktree; group: Group }) {
  const tab = group.active;
  const terms = group.tabs.filter(isTerm);
  if (!tab) {
    return (
      <div className="workspace-empty">
        {wt && (
          <button className="btn-big" onClick={() => void newSession(wt.path, findWorktree(wt.path)?.project.id)}>
            {t("term.open")} <kbd>{keyLabel("⌘T")}</kbd>
          </button>
        )}
      </div>
    );
  }
  if (group.mode === "grid" && isTerm(tab) && terms.length > 1) {
    const cols = Math.ceil(Math.sqrt(terms.length));
    return (
      <div className="grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {terms.map((t) => (
          <GridCell key={t} root={root} id={Number(t.slice(5))} />
        ))}
      </div>
    );
  }
  const rest = tab.slice(tab.indexOf(":") + 1);
  if (isTerm(tab))
    return (
      <div className="term-area">
        <TermPane root={root} id={Number(rest)} />
      </div>
    );
  if (tab.startsWith("doc:")) return <DocPane key={rest} root={root} docKey={rest} />;
  if (tab.startsWith("web:")) return <WebPanel key={rest} id={rest} />;
  if (tab.startsWith("sub:")) return <SubagentPanel key={tab} tab={tab} />;
  return wt ? <ToolView key={rest} wt={wt} tool={rest as Tool} /> : null;
}

function barIndex(nav: HTMLElement, x: number): number {
  const tabs = [...nav.querySelectorAll<HTMLElement>(":scope > .tab")];
  const i = tabs.findIndex((t) => {
    const r = t.getBoundingClientRect();
    return x < r.left + r.width / 2;
  });
  return i < 0 ? tabs.length : i;
}

function GroupView({ root, wt, group }: { root: string; wt?: Worktree; group: Group }) {
  const dragging = useLayout((s) => (s.dragging?.root === root ? s.dragging.tab : null));
  const [zone, setZone] = useState<"center" | Edge | null>(null);
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const terms = group.tabs.filter(isTerm).length;

  useEffect(() => {
    if (!dragging) {
      setZone(null);
      setInsertAt(null);
    }
  }, [dragging]);

  const mine = () => (current?.root === root ? current.tab : null);
  const drop = (e: React.DragEvent, d: Parameters<typeof moveTab>[2]) => {
    e.preventDefault();
    const tab = mine();
    endDrag();
    if (tab) moveTab(root, tab, d);
  };

  return (
    <div
      className="dock-group"
      data-group={group.id}
      onMouseDownCapture={() => focusGroup(root, group.id)}
      onFocusCapture={() => focusGroup(root, group.id)}
    >
      <nav
        className={`tabs dock-tabs ${insertAt !== null && insertAt >= group.tabs.length ? "drop-end" : ""}`}
        onDragOver={(e) => {
          if (!mine()) return;
          e.preventDefault();
          setInsertAt(barIndex(e.currentTarget, e.clientX));
        }}
        onDragLeave={() => setInsertAt(null)}
        onDrop={(e) => drop(e, { group: group.id, zone: "index", index: barIndex(e.currentTarget, e.clientX) })}
      >
        {group.tabs.map((t, i) => (
          <TabHead key={t} root={root} tab={t} active={t === group.active} dropBefore={insertAt === i} />
        ))}
        <span className="spacer" />
        {terms > 1 && (
          <button
            className={`icon-btn grid-toggle ${group.mode === "grid" ? "is-on" : ""}`}
            title={t("dock.toggleGrid")}
            onClick={() => setGroupMode(root, group.id, group.mode === "grid" ? "tabs" : "grid")}
          >
            ⊞
          </button>
        )}
      </nav>
      <div className="dock-body">
        {group.tabs.length ? (
          <Content root={root} wt={wt} group={group} />
        ) : (
          <p className="empty-hint dock-empty">{group.role === "terms" ? t("dock.emptyTerms") : t("dock.emptyDocs")}</p>
        )}
        {/* Always mounted (pointer events only while dragging), so a fast drop still lands here. */}
        <div
          className="drop-overlay"
          onDragOver={(e) => {
            if (!mine()) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            setZone(dropZone(e.clientX - r.left, e.clientY - r.top, r.width, r.height));
          }}
          onDragLeave={() => setZone(null)}
          onDrop={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            drop(e, { group: group.id, zone: dropZone(e.clientX - r.left, e.clientY - r.top, r.width, r.height) });
          }}
        >
          {dragging && zone && <div className={`drop-hint drop-${zone}`} />}
        </div>
      </div>
    </div>
  );
}

const MIN_PX = 120;

function SplitView({ root, wt, node }: { root: string; wt?: Worktree; node: Split }) {
  const ref = useRef<HTMLDivElement>(null);
  const row = node.dir === "row";

  const onDown = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    const box = ref.current!.getBoundingClientRect();
    const total = (row ? box.width : box.height) || 1;
    const start = row ? e.clientX : e.clientY;
    const sizes = [...node.sizes];
    const pair = sizes[i] + sizes[i + 1];
    const min = Math.min(MIN_PX / total, pair / 2);
    const move = (ev: MouseEvent) => {
      const d = ((row ? ev.clientX : ev.clientY) - start) / total;
      const a = Math.max(min, Math.min(pair - min, sizes[i] + d));
      const next = [...sizes];
      next[i] = a;
      next[i + 1] = pair - a;
      setSizes(root, node.id, next);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("is-resizing", "is-resizing-v");
    };
    document.body.classList.add("is-resizing");
    if (!row) document.body.classList.add("is-resizing-v");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div ref={ref} className={`dock-split dock-${node.dir}`}>
      {node.children.map((c, i) => (
        <div key={c.id} className="dock-cell" style={{ flex: `${node.sizes[i]} 1 0` }}>
          {i > 0 && <div className={`dock-splitter dock-splitter-${node.dir}`} onMouseDown={(e) => onDown(e, i - 1)} />}
          <NodeView root={root} wt={wt} node={c} />
        </div>
      ))}
    </div>
  );
}

function NodeView({ root, wt, node }: { root: string; wt?: Worktree; node: LNode }) {
  return node.kind === "group" ? (
    <GroupView root={root} wt={wt} group={node} />
  ) : (
    <SplitView root={root} wt={wt} node={node} />
  );
}

export function Dock({ root, wt }: { root: string; wt?: Worktree }) {
  const node = useLayout((s) => s.wt[root]?.root);
  const loaded = useStore((s) => s.sessionsLoaded);
  useEffect(() => {
    if (loaded) ensureLayout(root);
  }, [root, loaded]);
  if (!node) return <div className="dock" />;
  return (
    <div className="dock">
      <NodeView root={root} wt={wt} node={node} />
    </div>
  );
}
