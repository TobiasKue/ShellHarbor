// Pure helpers for the file previews: type detection, JSON/XML formatting with
// error positions, and resolving relative references of a previewed file.

import { t } from "../i18n";

export type PreviewKind = "json" | "xml" | "html" | "markdown" | "image" | "svg" | "pdf";

const KINDS: Record<string, PreviewKind> = {
  json: "json",
  webmanifest: "json",
  geojson: "json",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  xslt: "xml",
  plist: "xml",
  csproj: "xml",
  fsproj: "xml",
  vbproj: "xml",
  props: "xml",
  targets: "xml",
  resx: "xml",
  xaml: "xml",
  html: "html",
  htm: "html",
  md: "markdown",
  markdown: "markdown",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  ico: "image",
  svg: "svg",
  pdf: "pdf",
};

/** Preview type of a file, or null if it is shown as source only. */
export function previewKind(path: string): PreviewKind | null {
  const name = path.split("/").pop()!.toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return KINDS[name.slice(dot + 1)] ?? null;
}

/** Kinds that are binary on disk: no text model, no source view. */
export function isBinaryKind(kind: PreviewKind | null): boolean {
  return kind === "image" || kind === "pdf";
}

export interface SourceError {
  message: string;
  line: number;
  column: number;
}

/** 1-based line and column of a string offset. */
export function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let start = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      start = i + 1;
    }
  }
  return { line, column: offset - start + 1 };
}

// ---------- JSON ----------

/** Parsed JSON that keeps number literals and key order (and duplicates) as written. */
export type JsonNode =
  | { type: "object"; entries: [string, JsonNode][] }
  | { type: "array"; items: JsonNode[] }
  | { type: "string"; value: string }
  | { type: "number"; raw: string }
  | { type: "boolean"; value: boolean }
  | { type: "null" };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: SourceError };

class JsonError extends Error {
  constructor(
    message: string,
    public offset: number,
  ) {
    super(message);
  }
}

export function parseJson(text: string): ParseResult<JsonNode> {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const fail = (msg: string): never => {
    throw new JsonError(i >= text.length ? t("parse.unexpectedEnd") : msg, i);
  };
  const unexpected = () => fail(t("parse.unexpectedChar", { char: text[i] }));
  const str = (): string => {
    const start = i++;
    while (i < text.length && text[i] !== '"') {
      const c = text.charCodeAt(i);
      if (c < 0x20) fail(t("parse.controlChar"));
      if (text[i] === "\\") {
        i++;
        if (text[i] === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) fail(t("parse.badUnicode"));
          i += 4;
        } else if (!'"\\/bfnrt'.includes(text[i] ?? "")) fail(t("parse.badEscape"));
      }
      i++;
    }
    if (i >= text.length) {
      i = start;
      throw new JsonError(t("parse.unclosedString"), start);
    }
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): JsonNode => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const entries: [string, JsonNode][] = [];
      ws();
      if (text[i] === "}") {
        i++;
        return { type: "object", entries };
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail(text[i] === "}" ? t("parse.trailingComma", { char: "}" }) : t("parse.keyExpected"));
        const key = str();
        ws();
        if (text[i] !== ":") fail(t("parse.expected", { char: ":" }));
        i++;
        entries.push([key, value()]);
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "}") {
          i++;
          return { type: "object", entries };
        } else fail(t("parse.expectedEither", { a: ",", b: "}" }));
      }
    }
    if (c === "[") {
      i++;
      const items: JsonNode[] = [];
      ws();
      if (text[i] === "]") {
        i++;
        return { type: "array", items };
      }
      for (;;) {
        ws();
        if (text[i] === "]") fail(t("parse.trailingComma", { char: "]" }));
        items.push(value());
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "]") {
          i++;
          return { type: "array", items };
        } else fail(t("parse.expectedEither", { a: ",", b: "]" }));
      }
    }
    if (c === '"') return { type: "string", value: str() };
    for (const [word, node] of [
      ["true", { type: "boolean", value: true }],
      ["false", { type: "boolean", value: false }],
      ["null", { type: "null" }],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return node;
      }
    }
    const num = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
    num.lastIndex = i;
    const m = num.exec(text);
    if (m && m[0] !== "-") {
      i += m[0].length;
      return { type: "number", raw: m[0] };
    }
    return unexpected();
  };
  try {
    const v = value();
    ws();
    if (i < text.length) unexpected();
    return { ok: true, value: v };
  } catch (e) {
    if (!(e instanceof JsonError)) throw e;
    return { ok: false, error: { message: e.message, ...lineCol(text, e.offset) } };
  }
}

/** Pretty-prints parsed JSON with two-space indent. */
export function formatJson(node: JsonNode, depth = 0): string {
  const pad = "  ".repeat(depth + 1);
  const end = "  ".repeat(depth);
  switch (node.type) {
    case "object":
      if (!node.entries.length) return "{}";
      return `{\n${node.entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${formatJson(v, depth + 1)}`).join(",\n")}\n${end}}`;
    case "array":
      if (!node.items.length) return "[]";
      return `[\n${node.items.map((v) => pad + formatJson(v, depth + 1)).join(",\n")}\n${end}]`;
    case "string":
      return JSON.stringify(node.value);
    case "number":
      return node.raw;
    case "boolean":
      return String(node.value);
    case "null":
      return "null";
  }
}

// ---------- XML ----------

type XmlNode =
  | { type: "el"; name: string; attrs: string; children: XmlNode[] }
  | { type: "text"; text: string }
  | { type: "raw"; text: string };

/** Checks XML for well-formedness and pretty-prints it with two-space indent. */
export function formatXml(text: string): ParseResult<string> {
  const root: XmlNode[] = [];
  const stack: { el: Extract<XmlNode, { type: "el" }>; offset: number }[] = [];
  const out = () => (stack.length ? stack[stack.length - 1].el.children : root);
  const err = (message: string, offset: number): ParseResult<string> => ({
    ok: false,
    error: { message, ...lineCol(text, offset) },
  });
  const open = /<([A-Za-z_:][\w.:-]*)((?:\s+[A-Za-z_:][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  const close = /<\/([A-Za-z_:][\w.:-]*)\s*>/y;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    if (text[i] !== "<") {
      const next = text.indexOf("<", i);
      const end = next < 0 ? text.length : next;
      const chunk = text.slice(i, end).trim();
      if (chunk) {
        if (!stack.length) return err(t("parse.textOutsideRoot"), i + text.slice(i).search(/\S/));
        out().push({ type: "text", text: chunk.replace(/\s+/g, " ") });
      }
      i = end;
      continue;
    }
    const special: [string, string, string][] = [
      ["<!--", "-->", t("parse.unclosedComment")],
      ["<![CDATA[", "]]>", t("parse.unclosedCdata")],
      ["<?", "?>", t("parse.unclosedPi")],
    ];
    const sp = special.find(([s]) => text.startsWith(s, i));
    if (sp) {
      const end = text.indexOf(sp[1], i + sp[0].length);
      if (end < 0) return err(sp[2], i);
      out().push({ type: "raw", text: text.slice(i, end + sp[1].length) });
      i = end + sp[1].length;
      continue;
    }
    if (text.startsWith("<!", i)) {
      // DOCTYPE, possibly with an internal subset in brackets.
      let depth = 0;
      let j = i + 2;
      for (; j < text.length; j++) {
        if (text[j] === "[") depth++;
        else if (text[j] === "]") depth--;
        else if (text[j] === ">" && depth <= 0) break;
      }
      if (j >= text.length) return err(t("parse.unclosedDeclaration"), i);
      out().push({ type: "raw", text: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    close.lastIndex = i;
    let m = close.exec(text);
    if (m) {
      const top = stack.pop();
      if (!top) return err(t("parse.closeWithoutOpen", { name: m[1] }), i);
      if (top.el.name !== m[1]) return err(t("parse.tagMismatch", { name: m[1], open: top.el.name }), i);
      i += m[0].length;
      continue;
    }
    open.lastIndex = i;
    m = open.exec(text);
    if (m) {
      const el: XmlNode = {
        type: "el",
        name: m[1],
        attrs: m[2].trim().replace(/\s+(?=[\w:.-]+\s*=)/g, " "),
        children: [],
      };
      if (!stack.length && root.some((n) => n.type === "el")) return err(t("parse.multipleRoots"), i);
      out().push(el);
      if (!m[3]) stack.push({ el, offset: i });
      i += m[0].length;
      continue;
    }
    return err(t("parse.badTag"), i);
  }
  if (stack.length) {
    const top = stack[stack.length - 1];
    return err(t("parse.unclosedTag", { name: top.el.name }), top.offset);
  }
  if (!root.some((n) => n.type === "el")) return err(t("parse.noRoot"), text.length);
  const lines: string[] = [];
  const print = (n: XmlNode, depth: number) => {
    const pad = "  ".repeat(depth);
    if (n.type !== "el") {
      lines.push(pad + n.text);
      return;
    }
    const head = n.attrs ? `${n.name} ${n.attrs}` : n.name;
    if (!n.children.length) lines.push(`${pad}<${head}/>`);
    else if (n.children.length === 1 && n.children[0].type === "text")
      lines.push(`${pad}<${head}>${n.children[0].text}</${n.name}>`);
    else {
      lines.push(`${pad}<${head}>`);
      n.children.forEach((c) => print(c, depth + 1));
      lines.push(`${pad}</${n.name}>`);
    }
  };
  root.forEach((n) => print(n, 0));
  return { ok: true, value: lines.join("\n") + "\n" };
}

// ---------- references ----------

/** True for URLs that do not point into the file system (http, mailto, data, anchors …). */
export function isExternalRef(ref: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//") || ref.startsWith("#");
}

/**
 * Resolves a reference of a file in `dir` to an absolute path; strips query and anchor.
 * Root-relative references (`/img/a.png`) resolve against `root` if given.
 */
export function resolveRef(dir: string, ref: string, root?: string): string | null {
  if (!ref || isExternalRef(ref)) return null;
  let path = ref.replace(/[?#].*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep as written
  }
  const base = path.startsWith("/") ? (root ?? "") : dir;
  const parts = base.split("/").filter(Boolean);
  for (const p of path.split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return "/" + parts.join("/");
}

export function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** GitHub-style anchor of a heading text. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}
