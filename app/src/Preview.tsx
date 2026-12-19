// Rendered previews of files in a doc tab: JSON, XML, HTML, Markdown, images, PDF.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { editorOptions, monaco } from "./monaco";
import { api } from "./api";
import { openFile } from "./files";
import { openUrl } from "./openUrl";
import {
  dirOf,
  formatJson,
  formatXml,
  headingSlug,
  isExternalRef,
  parseJson,
  resolveRef,
  type JsonNode,
  type PreviewKind,
  type SourceError,
} from "./lib/preview";
import { t } from "./i18n";

/** URL of a local file over Tauri's asset protocol; null in the browser mock. */
export function assetUrl(path: string): string | null {
  try {
    return convertFileSrc(path);
  } catch {
    return null;
  }
}

/** Asset URL of a previewed file; also outside the projects, once the backend allows it. */
function usePreviewSrc(path: string): string | null | undefined {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const url = assetUrl(path);
    if (!url) return setSrc(null);
    let live = true;
    setSrc(undefined);
    api
      .allowPreviewFile(path)
      .catch(() => false)
      .then(() => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [path]);
  return src;
}

/** True once the files next to `path` may load (relative images); before that, nothing renders. */
function useFolderAllowed(path: string, wanted: boolean): boolean {
  const [ready, setReady] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    api
      .allowPreviewFolder(path)
      .catch(() => false)
      .then(() => live && setReady(path));
    return () => {
      live = false;
    };
  }, [path, wanted]);
  return !wanted || ready === path;
}

/** Asset URL of a folder with readable slashes, so relative URLs resolve against it. */
function assetDirUrl(dir: string): string | null {
  const url = assetUrl(dir);
  return url ? url.replace(/%2F/gi, "/").replace(/\/?$/, "/") : null;
}

/** The model's text, updated shortly after edits. */
function useModelText(model: monaco.editor.ITextModel): string {
  const [text, setText] = useState(() => model.getValue());
  useEffect(() => {
    let t = 0;
    const sub = model.onDidChangeContent(() => {
      window.clearTimeout(t);
      t = window.setTimeout(() => setText(model.getValue()), 300);
    });
    setText(model.getValue());
    return () => {
      window.clearTimeout(t);
      sub.dispose();
    };
  }, [model]);
  return text;
}

export interface PreviewProps {
  kind: PreviewKind;
  root: string;
  path: string;
  model?: monaco.editor.ITextModel;
  jsonView: "formatted" | "tree";
  /** Shows the source at a position, e.g. for a parse error. */
  showSource: (line: number, column: number) => void;
}

export function Preview(p: PreviewProps) {
  if (p.kind === "image") return <FileImagePreview path={p.path} />;
  if (p.kind === "pdf") return <PdfPreview path={p.path} />;
  if (!p.model) return null;
  return <TextPreview {...p} model={p.model} />;
}

function TextPreview({
  kind,
  root,
  path,
  model,
  jsonView,
  showSource,
}: PreviewProps & { model: monaco.editor.ITextModel }) {
  const text = useModelText(model);
  if (!useFolderAllowed(path, kind === "html" || kind === "markdown")) return null;
  switch (kind) {
    case "json":
      return <JsonPreview text={text} view={jsonView} showSource={showSource} />;
    case "xml":
      return <XmlPreview text={text} showSource={showSource} />;
    case "html":
      return <HtmlPreview text={text} path={path} />;
    case "markdown":
      return <MarkdownPreview text={text} root={root} path={path} />;
    case "svg":
      return <SvgPreview text={text} path={path} />;
    default:
      return null;
  }
}

function ParseError({
  what,
  error,
  showSource,
}: {
  what: string;
  error: SourceError;
  showSource: PreviewProps["showSource"];
}) {
  return (
    <div className="preview-error">
      <span>{t("preview.invalid", { what, message: error.message, line: error.line, column: error.column })}</span>
      <button onClick={() => showSource(error.line, error.column)}>{t("preview.goTo")}</button>
    </div>
  );
}

/** Read-only, highlighted code in its own Monaco model. */
function ReadOnlyCode({ text, language }: { text: string; language: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const edRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const model = monaco.editor.createModel("", language);
    const ed = monaco.editor.create(ref.current, { ...editorOptions, model, readOnly: true, domReadOnly: true });
    edRef.current = ed;
    return () => {
      ed.dispose();
      model.dispose();
      edRef.current = null;
    };
  }, [language]);
  useEffect(() => {
    const model = edRef.current?.getModel();
    if (model && model.getValue() !== text) model.setValue(text);
  }, [text, language]);
  return <div className="editor-host" ref={ref} />;
}

// ---------- JSON / XML ----------

function JsonPreview({
  text,
  view,
  showSource,
}: {
  text: string;
  view: "formatted" | "tree";
  showSource: PreviewProps["showSource"];
}) {
  const parsed = useMemo(() => parseJson(text), [text]);
  const formatted = useMemo(() => (parsed.ok ? formatJson(parsed.value) + "\n" : ""), [parsed]);
  if (!parsed.ok) return <ParseError what="JSON" error={parsed.error} showSource={showSource} />;
  if (view === "tree")
    return (
      <div className="json-tree">
        <JsonTreeNode node={parsed.value} depth={0} />
      </div>
    );
  return <ReadOnlyCode text={formatted} language="json" />;
}

function JsonValue({ node }: { node: JsonNode }) {
  switch (node.type) {
    case "string":
      return <span className="jt-string">{JSON.stringify(node.value)}</span>;
    case "number":
      return <span className="jt-number">{node.raw}</span>;
    case "boolean":
      return <span className="jt-bool">{String(node.value)}</span>;
    case "null":
      return <span className="jt-null">null</span>;
    default:
      return null;
  }
}

function JsonTreeNode({ node, depth, label }: { node: JsonNode; depth: number; label?: ReactNode }) {
  const key = label !== undefined && (
    <>
      <span className="jt-key">{label}</span>
      <span className="jt-punct">: </span>
    </>
  );
  if (node.type !== "object" && node.type !== "array")
    return (
      <div className="jt-leaf">
        {key}
        <JsonValue node={node} />
      </div>
    );
  const children =
    node.type === "object"
      ? node.entries.map(([k, v], i) => <JsonTreeNode key={i} node={v} depth={depth + 1} label={JSON.stringify(k)} />)
      : node.items.map((v, i) => <JsonTreeNode key={i} node={v} depth={depth + 1} label={i} />);
  const count = node.type === "object" ? `{${node.entries.length}}` : `[${node.items.length}]`;
  if (!children.length)
    return (
      <div className="jt-leaf">
        {key}
        <span className="jt-punct">{node.type === "object" ? "{}" : "[]"}</span>
      </div>
    );
  return (
    <details open={depth < 2}>
      <summary>
        {key}
        <span className="jt-count">{count}</span>
      </summary>
      <div className="jt-children">{children}</div>
    </details>
  );
}

function XmlPreview({ text, showSource }: { text: string; showSource: PreviewProps["showSource"] }) {
  const r = useMemo(() => formatXml(text), [text]);
  if (!r.ok) return <ParseError what="XML" error={r.error} showSource={showSource} />;
  return <ReadOnlyCode text={r.value} language="xml" />;
}

// ---------- HTML ----------

function HtmlPreview({ text, path }: { text: string; path: string }) {
  const base = assetDirUrl(dirOf(path));
  const html = useMemo(() => {
    if (!base) return text;
    const tag = `<base href="${base.replace(/"/g, "&quot;")}">`;
    return /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, (m) => m + tag) : tag + text;
  }, [text, base]);
  return (
    <div className="preview-html">
      {!base && <div className="preview-note">{t("preview.htmlAppOnly")}</div>}
      {/* No scripts, no same origin: the page cannot reach the app. */}
      <iframe title={t("preview.htmlTitle")} sandbox="" srcDoc={html} />
    </div>
  );
}

// ---------- Markdown ----------

let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;
function loadMermaid() {
  mermaidLoad ??= import("mermaid").then((m) => {
    m.default.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict" });
    return m.default;
  });
  return mermaidLoad;
}
let mermaidSeq = 0;

/** Resolver used by the sanitizer hook while one document is rendered. */
let imageResolver: ((src: string) => string | null) | null = null;
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (!imageResolver || node.tagName !== "IMG") return;
  const src = node.getAttribute("src") ?? "";
  if (!src || /^(https?|data):/i.test(src)) return;
  const url = imageResolver(src);
  if (url) node.setAttribute("src", url);
  else {
    node.removeAttribute("src");
    node.setAttribute("data-missing", src);
  }
});

function languageId(name: string): string | null {
  const n = name.toLowerCase();
  const l = monaco.languages.getLanguages().find((x) => x.id === n || x.aliases?.some((a) => a.toLowerCase() === n));
  return l?.id ?? null;
}

function missingImage(img: HTMLImageElement) {
  const span = document.createElement("span");
  span.className = "preview-missing";
  const src = img.getAttribute("data-missing") ?? img.src;
  span.textContent = img.alt
    ? t("preview.imageMissingNamed", { alt: img.alt, src })
    : t("preview.imageMissing", { src });
  img.replaceWith(span);
}

function MarkdownPreview({ text, root, path }: { text: string; root: string; path: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const dir = dirOf(path);
  const html = useMemo(() => {
    const raw = marked.parse(text, { gfm: true, async: false });
    imageResolver = (src) => {
      const abs = resolveRef(dir, src, root);
      return abs ? assetUrl(abs) : null;
    };
    try {
      return DOMPurify.sanitize(raw);
    } finally {
      imageResolver = null;
    }
  }, [text, dir, root]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    el.innerHTML = html;
    const seen = new Map<string, number>();
    el.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6").forEach((h) => {
      const slug = headingSlug(h.textContent ?? "");
      const n = seen.get(slug) ?? 0;
      seen.set(slug, n + 1);
      h.id = n ? `${slug}-${n}` : slug;
    });
    el.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
      if (img.hasAttribute("data-missing")) missingImage(img);
      else img.addEventListener("error", () => missingImage(img), { once: true });
    });
    el.querySelectorAll<HTMLElement>("pre > code").forEach((code) => {
      const lang = /language-([\w+#-]+)/.exec(code.className)?.[1];
      if (!lang) return;
      const pre = code.parentElement!;
      const source = (code.textContent ?? "").replace(/\n$/, "");
      if (lang === "mermaid") {
        const box = document.createElement("div");
        box.className = "mermaid-box";
        box.textContent = t("preview.drawing");
        pre.replaceWith(box);
        void loadMermaid()
          .then((m) => m.render(`mermaid-${++mermaidSeq}`, source))
          .then((r) => {
            if (live) box.innerHTML = r.svg;
          })
          .catch((e: unknown) => {
            if (!live) return;
            box.className = "mermaid-box mermaid-error";
            box.textContent = t("preview.mermaidError", { error: e instanceof Error ? e.message : String(e) });
          });
        return;
      }
      const id = languageId(lang);
      if (id)
        void monaco.editor.colorize(source, id, {}).then((h) => {
          if (live) code.innerHTML = h;
        });
    });
    return () => {
      live = false;
    };
  }, [html]);

  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    const href = a?.getAttribute("href");
    if (!a || !href) return;
    e.preventDefault();
    if (href.startsWith("#")) {
      ref.current?.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)?.scrollIntoView();
    } else if (isExternalRef(href)) {
      if (/^(https?|mailto):/i.test(href)) openUrl(href);
    } else {
      const abs = resolveRef(dir, href, root);
      if (abs) openFile(root, abs);
    }
  };

  return (
    <div className="preview-scroll">
      <div className="markdown-body" ref={ref} onClick={onClick} />
    </div>
  );
}

// ---------- images, PDF ----------

function SvgPreview({ text, path }: { text: string; path: string }) {
  const url = useMemo(() => URL.createObjectURL(new Blob([text], { type: "image/svg+xml" })), [text]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <ImagePreview path={path} src={url} />;
}

function FileImagePreview({ path }: { path: string }) {
  const src = usePreviewSrc(path);
  return src === undefined ? null : <ImagePreview path={path} src={src} />;
}

function ImagePreview({ path, src }: { path: string; src: string | null }) {
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setSize(null);
  }, [src]);
  const name = path.split("/").pop();
  const step = (f: number) =>
    setZoom((z) => {
      const cur = z === "fit" ? 1 : z;
      return Math.min(32, Math.max(1 / 16, cur * f));
    });
  if (!src || failed)
    return (
      <div className="viewer-message">
        {src ? t("preview.loadFailed", { name: name ?? "" }) : t("preview.imageAppOnly")}
      </div>
    );
  const style =
    zoom === "fit"
      ? { maxWidth: "100%", maxHeight: "100%" }
      : size
        ? { width: size.w * zoom, height: size.h * zoom, maxWidth: "none" }
        : undefined;
  return (
    <div className="preview-image">
      <div className="viewer-toolbar">
        <button onClick={() => step(1 / 1.25)} title={t("preview.zoomOut")}>
          −
        </button>
        <button onClick={() => setZoom(1)} className={zoom === 1 ? "is-on" : ""}>
          {t("preview.actualSize")}
        </button>
        <button onClick={() => setZoom("fit")} className={zoom === "fit" ? "is-on" : ""}>
          {t("preview.fit")}
        </button>
        <button onClick={() => step(1.25)} title={t("preview.zoomIn")}>
          +
        </button>
        {zoom !== "fit" && <span className="side-meta">{Math.round(zoom * 100)} %</span>}
        <span className="spacer" />
        {size && (
          <span className="side-meta">
            {size.w} × {size.h} px
          </span>
        )}
      </div>
      <div className={`preview-image-stage ${zoom === "fit" ? "is-fit" : ""}`}>
        <img
          src={src}
          alt={name}
          style={style}
          className={zoom !== "fit" && zoom >= 4 ? "is-pixelated" : ""}
          onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          onError={() => setFailed(true)}
        />
      </div>
    </div>
  );
}

function PdfPreview({ path }: { path: string }) {
  const src = usePreviewSrc(path);
  // The asset protocol sniffs the type from the content: only a file that really starts with
  // `%PDF-` goes into the frame, anything else (e.g. HTML named .pdf) would run as a page there.
  const [isPdf, setIsPdf] = useState<boolean | null>(null);
  useEffect(() => {
    if (!src) return;
    let live = true;
    setIsPdf(null);
    api
      .isPdf(path)
      .catch(() => false)
      .then((ok) => live && setIsPdf(ok));
    return () => {
      live = false;
    };
  }, [path, src]);
  if (src === undefined) return null;
  if (!src) return <div className="viewer-message">{t("preview.pdfAppOnly")}</div>;
  if (isPdf === null) return null;
  if (!isPdf)
    return <div className="viewer-message">{t("preview.notPdf", { name: path.split("/").pop() ?? path })}</div>;
  return (
    <div className="preview-html">
      <iframe title={t("preview.pdfTitle")} src={src} />
    </div>
  );
}
