import { beforeEach, describe, expect, it } from "vitest";
import {
  formatJson,
  formatXml,
  headingSlug,
  isExternalRef,
  lineCol,
  parseJson,
  previewKind,
  resolveRef,
} from "./preview";
import { setLang } from "../i18n";

// Parse error messages are asserted in German.
beforeEach(() => setLang("de"));

describe("previewKind", () => {
  it("detects kinds by extension, case-insensitive", () => {
    expect(previewKind("/a/package.json")).toBe("json");
    expect(previewKind("/a/App.csproj")).toBe("xml");
    expect(previewKind("/a/index.HTM")).toBe("html");
    expect(previewKind("/a/README.md")).toBe("markdown");
    expect(previewKind("/a/logo.JPEG")).toBe("image");
    expect(previewKind("/a/icon.svg")).toBe("svg");
    expect(previewKind("/a/doc.pdf")).toBe("pdf");
  });
  it("returns null for source-only files", () => {
    expect(previewKind("/a/main.ts")).toBeNull();
    expect(previewKind("/a/Makefile")).toBeNull();
  });
});

describe("parseJson / formatJson", () => {
  it("pretty-prints and keeps number literals", () => {
    const r = parseJson('{"a":[1,2.50,{"b":null}],"big":12345678901234567890,"e":{}}');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(formatJson(r.value)).toBe(
      '{\n  "a": [\n    1,\n    2.50,\n    {\n      "b": null\n    }\n  ],\n  "big": 12345678901234567890,\n  "e": {}\n}',
    );
  });
  it("reports the error position", () => {
    const r = parseJson('{\n  "a": 1,\n  "b": tru\n}');
    expect(r).toEqual({ ok: false, error: { message: "Unerwartetes Zeichen „t“", line: 3, column: 8 } });
  });
  it("reports a trailing comma and an unexpected end", () => {
    const r = parseJson('{"a": 1,\n}');
    expect(!r.ok && r.error).toMatchObject({ line: 2, column: 1, message: "Komma vor „}“ zu viel" });
    const e = parseJson('{"a": [1, 2');
    expect(!e.ok && e.error.message).toBe("Unerwartetes Dateiende");
  });
  it("decodes escapes and rejects bad ones", () => {
    const r = parseJson('"a\\n\\u00e4"');
    expect(r.ok && r.value).toEqual({ type: "string", value: "a\nä" });
    expect(parseJson('"\\x"').ok).toBe(false);
  });
});

describe("formatXml", () => {
  it("indents nested elements and keeps text inline", () => {
    const r = formatXml('<?xml version="1.0"?><a x="1"  y=\'2\'><b>hi</b><c/><!-- c --></a>');
    expect(r).toEqual({
      ok: true,
      value: '<?xml version="1.0"?>\n<a x="1" y=\'2\'>\n  <b>hi</b>\n  <c/>\n  <!-- c -->\n</a>\n',
    });
  });
  it("reports mismatched tags with line", () => {
    const r = formatXml("<a>\n  <b>\n  </c>\n</a>");
    expect(r).toEqual({ ok: false, error: { message: "</c> passt nicht zu <b>", line: 3, column: 3 } });
  });
  it("reports unclosed elements", () => {
    const r = formatXml("<a>\n<b>");
    expect(!r.ok && r.error).toMatchObject({ message: "<b> wird nicht geschlossen", line: 2 });
  });
  it("accepts doctype and CDATA", () => {
    const r = formatXml("<!DOCTYPE a [<!ENTITY x 'y'>]><a><![CDATA[<raw>]]></a>");
    expect(r.ok).toBe(true);
  });
});

describe("references", () => {
  it("resolves relative and root-relative paths", () => {
    expect(resolveRef("/p/docs", "img/a.png")).toBe("/p/docs/img/a.png");
    expect(resolveRef("/p/docs", "../a%20b.png?x=1#y")).toBe("/p/a b.png");
    expect(resolveRef("/p/docs", "/logo.svg", "/p")).toBe("/p/logo.svg");
  });
  it("leaves URLs alone", () => {
    expect(isExternalRef("https://x.de")).toBe(true);
    expect(isExternalRef("#top")).toBe(true);
    expect(resolveRef("/p", "data:image/png;base64,AA")).toBeNull();
  });
  it("computes line and column", () => {
    expect(lineCol("ab\ncd", 4)).toEqual({ line: 2, column: 2 });
  });
});

describe("headingSlug", () => {
  it("matches GitHub anchors", () => {
    expect(headingSlug("Café Zürich Ångström!")).toBe("café-zürich-ångström");
    expect(headingSlug("API v2.0 – Hinweise")).toBe("api-v20--hinweise");
  });
});
