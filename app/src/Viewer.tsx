import { useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { api, errorText } from "./api";
import { editorOptions, languageFor, monaco } from "./monaco";
import { checkDisk, isDirty, openDoc, reloadDoc, releaseDoc, saveDoc, type Doc } from "./docs";
import {
  closeItem,
  openChange,
  refreshChanges,
  reviewList,
  setReviewed,
  useFiles,
  type Side,
  type ViewerItem,
} from "./files";
import { showError } from "./store";
import { parseConflicts, resolve, type Resolution } from "./lib/conflicts";
import { lineChanges } from "./lib/linediff";
import { isBinaryKind, previewKind } from "./lib/preview";
import { Preview } from "./Preview";
import { t } from "./i18n";

/** Loads the doc for `path` while the component is mounted. */
function useDoc(path: string, key: string) {
  const [state, setState] = useState<{ doc?: Doc; message?: string }>({});
  useEffect(() => {
    let live = true;
    setState({});
    if (!path) return;
    void openDoc(path, key).then((r) => live && setState("doc" in r ? { doc: r.doc } : { message: r.message }));
    return () => {
      live = false;
      releaseDoc(path, key);
    };
  }, [path, key]);
  return state;
}

/** Watches the file on disk while shown; returns a pending conflict, if any. */
function useDiskWatch(doc: Doc | undefined) {
  const [conflict, setConflict] = useState<"conflict" | "deleted" | null>(null);
  useEffect(() => {
    if (!doc) return;
    const check = () => void checkDisk(doc).then((r) => setConflict(r === "conflict" || r === "deleted" ? r : null));
    check();
    const t = window.setInterval(check, 2000);
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("focus", check);
    };
  }, [doc]);
  return [conflict, setConflict] as const;
}

async function save(doc: Doc) {
  try {
    await saveDoc(doc);
  } catch (e) {
    showError(e);
  }
}

function DiskBanner({ doc, kind, onDone }: { doc: Doc; kind: "conflict" | "deleted"; onDone: () => void }) {
  return (
    <div className="viewer-banner">
      {kind === "deleted" ? (
        <span>{t("viewer.deletedOnDisk")}</span>
      ) : (
        <>
          <span>{t("viewer.changedOnDisk")}</span>
          <button onClick={() => void reloadDoc(doc).then(onDone)}>{t("viewer.reload")}</button>
          <button onClick={() => void save(doc).then(onDone)}>{t("viewer.keepMine")}</button>
        </>
      )}
    </div>
  );
}

function bindSave(editor: monaco.editor.ICodeEditor, doc: Doc) {
  // Inner editors of a diff editor are standalone editors at runtime, too.
  const ed = editor as monaco.editor.IStandaloneCodeEditor;
  if (typeof ed.addAction !== "function") return;
  ed.addAction({
    id: "harbor.save",
    label: t("viewer.save"),
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => void save(doc),
  });
}

/** Preview or source per viewer key, so switching tabs keeps the choice. */
interface ViewMode {
  source: boolean;
  jsonView: "formatted" | "tree";
}
const viewModes = new Map<string, ViewMode>();

function FileEditor({ root, item }: { root: string; item: Extract<ViewerItem, { kind: "file" }> }) {
  const ref = useRef<HTMLDivElement>(null);
  const edRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const kind = previewKind(item.path);
  const binary = isBinaryKind(kind);
  const { doc, message } = useDoc(binary ? "" : item.path, binary ? "" : item.key);
  const [conflict, setConflict] = useDiskWatch(doc);
  const [mode, setModeState] = useState<ViewMode>(
    () => viewModes.get(item.key) ?? { source: false, jsonView: "formatted" },
  );
  const setMode = (m: Partial<ViewMode>) =>
    setModeState((cur) => {
      const next = { ...cur, ...m };
      viewModes.set(item.key, next);
      return next;
    });
  const showPreview = !!kind && !mode.source;

  useEffect(() => {
    if (!doc || !ref.current) return;
    const ed = monaco.editor.create(ref.current, { ...editorOptions, model: doc.model });
    edRef.current = ed;
    bindSave(ed, doc);
    const jump = (r: { path: string; line: number; column: number } | null) => {
      if (r && r.path === doc.path) jumpTo(ed, r.line, r.column, () => setMode({ source: true }));
    };
    jump(useFiles.getState().reveal);
    const unsub = useFiles.subscribe((s, p) => s.reveal !== p.reveal && jump(s.reveal));
    return () => {
      unsub();
      ed.dispose();
      edRef.current = null;
    };
  }, [doc]);

  const showSource = (line: number, column: number) =>
    jumpTo(edRef.current, line, column, () => setMode({ source: true }));

  if (message) return <div className="viewer-message">{message}</div>;
  return (
    <div className="viewer-body">
      {kind && (
        <div className="viewer-toolbar">
          {!binary && (
            <div className="segmented">
              <button className={showPreview ? "is-on" : ""} onClick={() => setMode({ source: false })}>
                {t("viewer.preview")}
              </button>
              <button className={showPreview ? "" : "is-on"} onClick={() => setMode({ source: true })}>
                {t("viewer.source")}
              </button>
            </div>
          )}
          {kind === "json" && showPreview && (
            <div className="segmented">
              <button
                className={mode.jsonView === "formatted" ? "is-on" : ""}
                onClick={() => setMode({ jsonView: "formatted" })}
              >
                {t("viewer.formatted")}
              </button>
              <button className={mode.jsonView === "tree" ? "is-on" : ""} onClick={() => setMode({ jsonView: "tree" })}>
                {t("viewer.tree")}
              </button>
            </div>
          )}
          <span className="spacer" />
          <span className="side-meta">{item.rel}</span>
        </div>
      )}
      {doc && conflict && <DiskBanner doc={doc} kind={conflict} onDone={() => setConflict(null)} />}
      {kind && showPreview && (
        <div className="preview-host">
          <Preview
            kind={kind}
            root={root}
            path={item.path}
            model={doc?.model}
            jsonView={mode.jsonView}
            showSource={showSource}
          />
        </div>
      )}
      {!binary && <div className="editor-host" ref={ref} style={showPreview ? { display: "none" } : undefined} />}
    </div>
  );
}

/** Switches to the source view, then reveals a position once it is laid out. */
function jumpTo(ed: monaco.editor.IStandaloneCodeEditor | null, line: number, column: number, show: () => void) {
  show();
  requestAnimationFrame(() => {
    if (!ed) return;
    ed.layout();
    ed.revealLineInCenter(line);
    ed.setPosition({ lineNumber: line, column });
    ed.focus();
  });
}

async function sideText(root: string, rel: string, side: Side): Promise<string> {
  if (!side.rev) return "";
  return (await api.gitShow(root, side.rev, rel)) ?? "";
}

function DiffView({ root, item }: { root: string; item: Extract<ViewerItem, { kind: "diff" }> }) {
  const ref = useRef<HTMLDivElement>(null);
  const editable = item.right.rev === "worktree";
  const { doc, message } = useDoc(editable ? item.path : "", editable ? item.key : "");
  const [sideBySide, setSideBySide] = useState(true);
  const [conflict, setConflict] = useDiskWatch(editable ? doc : undefined);
  const diffRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ref.current || (editable && !doc && !message)) return;
    let disposed = false;
    const lang = languageFor(item.path);
    const ed = monaco.editor.createDiffEditor(ref.current, {
      ...editorOptions,
      renderSideBySide: sideBySide,
      originalEditable: false,
      readOnly: !editable || !doc,
      ignoreTrimWhitespace: false,
      renderOverviewRuler: true,
    });
    diffRef.current = ed;
    const owned: monaco.editor.ITextModel[] = [];
    void (async () => {
      try {
        const leftText = await sideText(root, item.origRel ?? item.rel, item.left);
        const original = monaco.editor.createModel(leftText, lang);
        owned.push(original);
        let modified: monaco.editor.ITextModel;
        if (editable && doc) modified = doc.model;
        else {
          modified = monaco.editor.createModel(editable ? "" : await sideText(root, item.rel, item.right), lang);
          owned.push(modified);
        }
        if (disposed) return;
        ed.setModel({ original, modified });
        if (editable && doc) bindSave(ed.getModifiedEditor(), doc);
      } catch (e) {
        setError(errorText(e));
      }
    })();
    return () => {
      disposed = true;
      ed.dispose();
      owned.forEach((m) => m.dispose());
      diffRef.current = null;
    };
  }, [root, item, doc, message, editable, sideBySide]);

  const go = (dir: "next" | "previous") => diffRef.current?.goToDiff(dir);

  return (
    <div className="viewer-body">
      <div className="viewer-toolbar">
        <span className="side-label">{item.left.label}</span>
        <span className="side-arrow">→</span>
        <span className="side-label">{item.right.label}</span>
        {item.origRel && <span className="side-meta">{t("diff.renamedFrom", { path: item.origRel })}</span>}
        <span className="spacer" />
        <button onClick={() => go("previous")} title={t("diff.previous")}>
          ↑
        </button>
        <button onClick={() => go("next")} title={t("diff.next")}>
          ↓
        </button>
        <button onClick={() => setSideBySide(!sideBySide)}>
          {sideBySide ? t("diff.inline") : t("diff.sideBySide")}
        </button>
        <ReviewButton root={root} rel={item.rel} itemKey={item.key} preview={!!item.preview} />
      </div>
      {doc && conflict && <DiskBanner doc={doc} kind={conflict} onDone={() => setConflict(null)} />}
      {(error || (editable && message)) && <div className="viewer-message">{error ?? message}</div>}
      <div className="editor-host" ref={ref} />
    </div>
  );
}

/** Confirms the review of the shown file and moves on to the next open one; after the last one a preview tab closes. */
function ReviewButton({
  root,
  rel,
  itemKey,
  preview,
}: {
  root: string;
  rel: string;
  itemKey: string;
  preview: boolean;
}) {
  const inScope = useFiles((s) => reviewList(root, s).some((c) => c.rel === rel));
  const done = useFiles((s) => !!s.reviewed[root]?.[rel]);
  if (!inScope) return null;
  const next = async () => {
    await setReviewed(root, [rel], !done);
    if (done) return;
    const s = useFiles.getState();
    const open = reviewList(root, s).filter((c) => !s.reviewed[root]?.[c.rel]);
    if (open.length) openChange(root, open[0], s.mergeBase[root] ?? null);
    else if (preview) closeItem(root, itemKey);
  };
  return (
    <button className={done ? "review-done" : "primary"} onClick={() => void next()} title={t("review.confirmTitle")}>
      {done ? t("review.doneButton") : t("review.next")}
    </button>
  );
}

const OURS_COLOR = "rgba(124, 196, 255, 0.9)";
const THEIRS_COLOR = "rgba(199, 160, 255, 0.9)";
const CONFLICT_COLOR = "rgba(255, 170, 60, 0.95)";

/** Marks the lines one side changed against the merge base: background, gutter bar, scrollbar. */
function sideDecorations(base: string, text: string, side: "ours" | "theirs", lineCount: number) {
  const { changed, removedBefore } = lineChanges(base, text);
  const color = side === "ours" ? OURS_COLOR : THEIRS_COLOR;
  const d: monaco.editor.IModelDeltaDecoration[] = changed.map(([a, b]) => ({
    range: new monaco.Range(a + 1, 1, b + 1, 1),
    options: {
      isWholeLine: true,
      className: `mc-${side}-line`,
      linesDecorationsClassName: `mc-bar mc-${side}-bar`,
      overviewRuler: { color, position: monaco.editor.OverviewRulerLane.Full },
    },
  }));
  for (const at of removedBefore) {
    const line = Math.min(at + 1, Math.max(1, lineCount));
    d.push({
      range: new monaco.Range(line, 1, line, 1),
      options: {
        isWholeLine: true,
        className: at >= lineCount ? "mc-removed-after" : "mc-removed-before",
        overviewRuler: { color, position: monaco.editor.OverviewRulerLane.Full },
      },
    });
  }
  return d;
}

/** Scrolls a side pane to where a conflict's text of that side appears. */
function revealText(ed: monaco.editor.IStandaloneCodeEditor | null, lines: string[]) {
  const needle = lines.find((l) => l.trim().length > 2)?.trim();
  const model = ed?.getModel();
  if (!ed || !model || !needle) return;
  const m = model.findMatches(needle, false, false, true, null, false, 1)[0];
  if (m) ed.revealLineInCenter(m.range.startLineNumber);
}

function MergeView({ root, item }: { root: string; item: Extract<ViewerItem, { kind: "merge" }> }) {
  const resultRef = useRef<HTMLDivElement>(null);
  const oursRef = useRef<HTMLDivElement>(null);
  const theirsRef = useRef<HTMLDivElement>(null);
  const { doc, message } = useDoc(item.path, item.key);
  const [count, setCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const edRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const oursEdRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const theirsEdRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);

  useEffect(() => {
    if (!doc || !resultRef.current || !oursRef.current || !theirsRef.current) return;
    const lang = languageFor(item.path);
    const ro = { ...editorOptions, readOnly: true, lineNumbers: "on" as const, stickyScroll: { enabled: false } };
    const oursModel = monaco.editor.createModel("", lang);
    const theirsModel = monaco.editor.createModel("", lang);
    const oursEd = monaco.editor.create(oursRef.current, { ...ro, model: oursModel });
    const theirsEd = monaco.editor.create(theirsRef.current, { ...ro, model: theirsModel });
    oursEdRef.current = oursEd;
    theirsEdRef.current = theirsEd;
    // Each side against the merge base (stage 1): what that side changed.
    const show = (stage: string) => api.gitShow(root, stage, item.rel).catch(() => null);
    void Promise.all([show(":1"), show(":2"), show(":3")]).then(([base, ours, theirs]) => {
      if (oursModel.isDisposed()) return;
      oursModel.setValue(ours ?? t("merge.missing"));
      theirsModel.setValue(theirs ?? t("merge.missing"));
      if (ours !== null)
        oursEd.createDecorationsCollection().set(sideDecorations(base ?? "", ours, "ours", oursModel.getLineCount()));
      if (theirs !== null)
        theirsEd
          .createDecorationsCollection()
          .set(sideDecorations(base ?? "", theirs, "theirs", theirsModel.getLineCount()));
    });

    const ed = monaco.editor.create(resultRef.current, { ...editorOptions, model: doc.model, glyphMargin: true });
    edRef.current = ed;
    bindSave(ed, doc);
    const deco = ed.createDecorationsCollection();
    const paint = () => {
      const lines = doc.model.getLinesContent();
      const cs = parseConflicts(lines);
      setCount(cs.length);
      setCurrent((c) => Math.min(c, Math.max(0, cs.length - 1)));
      const d: monaco.editor.IModelDeltaDecoration[] = [];
      const range = (a: number, b: number) => new monaco.Range(a + 1, 1, b + 1, 1);
      const whole = (a: number, b: number, className: string, bar?: string) =>
        d.push({
          range: range(a, b),
          options: { isWholeLine: true, className, linesDecorationsClassName: bar },
        });
      for (const c of cs) {
        whole(c.start, c.start, "mc-marker");
        whole(c.start + 1, (c.base ?? c.sep) - 1, "mc-ours", "mc-bar mc-ours-bar");
        if (c.base !== null) whole(c.base, c.sep - 1, "mc-base", "mc-bar mc-base-bar");
        whole(c.sep, c.sep, "mc-marker");
        whole(c.sep + 1, c.end - 1, "mc-theirs", "mc-bar mc-theirs-bar");
        whole(c.end, c.end, "mc-marker");
        // The whole conflict in the scrollbar, so every one is visible at a glance.
        d.push({
          range: range(c.start, c.end),
          options: {
            isWholeLine: true,
            overviewRuler: { color: CONFLICT_COLOR, position: monaco.editor.OverviewRulerLane.Full },
          },
        });
      }
      deco.set(d.filter((x) => x.range.startLineNumber <= x.range.endLineNumber));
    };
    paint();
    const sub = doc.model.onDidChangeContent(paint);
    return () => {
      sub.dispose();
      ed.dispose();
      oursEd.dispose();
      theirsEd.dispose();
      oursModel.dispose();
      theirsModel.dispose();
      edRef.current = null;
      oursEdRef.current = null;
      theirsEdRef.current = null;
    };
  }, [doc, root, item]);

  const reveal = (i: number) => {
    if (!doc || !edRef.current) return;
    const c = parseConflicts(doc.model.getLinesContent())[i];
    if (c) {
      edRef.current.revealLineInCenter(c.start + 1);
      edRef.current.setPosition({ lineNumber: c.start + 1, column: 1 });
      const lines = doc.model.getLinesContent();
      revealText(oursEdRef.current, lines.slice(c.start + 1, c.base ?? c.sep));
      revealText(theirsEdRef.current, lines.slice(c.sep + 1, c.end));
    }
    setCurrent(i);
  };

  const apply = (how: Resolution) => {
    if (!doc) return;
    const text = resolve(doc.model.getValue(), current, how);
    doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text }], () => null);
    setTimeout(() => reveal(Math.min(current, parseConflicts(doc.model.getLinesContent()).length - 1)), 0);
  };

  const markResolved = async () => {
    if (!doc) return;
    if (count > 0) {
      const ok = await ask(t("merge.resolve.message", { count }), {
        title: t("merge.resolve.title"),
        kind: "warning",
        okLabel: t("merge.resolve.ok"),
        cancelLabel: t("common.cancel"),
      });
      if (!ok) return;
    }
    try {
      if (isDirty(doc)) await saveDoc(doc);
      await api.gitStage(root, [item.rel]);
      await refreshChanges(root);
      closeItem(root, item.key);
    } catch (e) {
      showError(e);
    }
  };

  if (message) return <div className="viewer-message">{message}</div>;
  return (
    <div className="viewer-body merge">
      <div className="merge-top">
        <div className="merge-pane">
          <div className="merge-label mc-ours-label">{t("merge.ours")}</div>
          <div className="editor-host" ref={oursRef} />
        </div>
        <div className="merge-pane">
          <div className="merge-label mc-theirs-label">{t("merge.theirs")}</div>
          <div className="editor-host" ref={theirsRef} />
        </div>
      </div>
      <div className="viewer-toolbar">
        <span className="side-label">{t("merge.result")}</span>
        {count > 0 ? (
          <>
            <button onClick={() => reveal((current - 1 + count) % count)}>◀</button>
            <span>{t("merge.conflict", { index: current + 1, count })}</span>
            <button onClick={() => reveal((current + 1) % count)}>▶</button>
            <button onClick={() => apply("ours")}>Ours</button>
            <button onClick={() => apply("theirs")}>Theirs</button>
            <button onClick={() => apply("both")}>{t("merge.both")}</button>
          </>
        ) : (
          <span className="side-meta">{t("merge.noMarkers")}</span>
        )}
        <span className="spacer" />
        <button className="primary" onClick={() => void markResolved()}>
          {t("merge.markResolved")}
        </button>
      </div>
      <div className="editor-host merge-result" ref={resultRef} />
    </div>
  );
}

/** Tab label and tooltip of a viewer item. */
export function docLabel(item: ViewerItem): { label: string; title: string } {
  const name = item.rel.split("/").pop() ?? item.rel;
  const prefix = item.kind === "diff" ? "Δ " : item.kind === "merge" ? "⚠ " : "";
  const title = item.kind === "diff" ? `${item.rel}: ${item.left.label} → ${item.right.label}` : item.rel;
  return { label: prefix + name, title };
}

export async function closeWithCheck(root: string, item: ViewerItem) {
  if (useFiles.getState().dirty[item.key]) {
    const ok = await ask(t("viewer.unsaved.message", { path: item.rel }), {
      title: t("viewer.unsaved.title"),
      kind: "warning",
      okLabel: t("common.discard"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    const r = await openDoc(item.path, "__discard__");
    if ("doc" in r) await reloadDoc(r.doc);
    releaseDoc(item.path, "__discard__");
  }
  closeItem(root, item.key);
}

export function DocView({ root, item }: { root: string; item: ViewerItem }) {
  return (
    <section className="viewer">
      {item.kind === "file" ? (
        <FileEditor key={item.key} root={root} item={item} />
      ) : item.kind === "diff" ? (
        <DiffView key={item.key} root={root} item={item} />
      ) : (
        <MergeView key={item.key} root={root} item={item} />
      )}
    </section>
  );
}
