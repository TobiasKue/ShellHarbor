import { afterEach, describe, expect, it } from "vitest";
import { format, getLang, pickLang, setLang, t } from ".";
import { de } from "./de";
import { en } from "./en";

const start = getLang();
afterEach(() => setLang(start));

describe("i18n", () => {
  it("picks German only if the first preferred language is German", () => {
    expect(pickLang(["de-DE", "en-US"])).toBe("de");
    expect(pickLang(["DE"])).toBe("de");
    expect(pickLang(["de-CH"])).toBe("de");
    expect(pickLang(["en-US", "de-DE"])).toBe("en");
    expect(pickLang(["fr-FR"])).toBe("en");
    expect(pickLang([])).toBe("en");
  });

  it("lets a valid override win over the system language", () => {
    expect(pickLang(["de-DE"], "en")).toBe("en");
    expect(pickLang(["en-US"], "de")).toBe("de");
    expect(pickLang(["de-DE"], "fr")).toBe("de");
    expect(pickLang(["en-US"], null)).toBe("en");
  });

  it("fills placeholders and keeps unknown ones", () => {
    expect(format("{a} and {b}", { a: 1, b: "x" })).toBe("1 and x");
    expect(format("{a} {missing}", { a: "x" })).toBe("x {missing}");
    expect(format("no params")).toBe("no params");
    setLang("de");
    expect(t("app.fileNotFound", { path: "/a/b.ts" })).toBe("Datei nicht gefunden: /a/b.ts");
    setLang("en");
    expect(t("app.fileNotFound", { path: "/a/b.ts" })).toBe("File not found: /a/b.ts");
  });

  it("chooses plural forms by count", () => {
    setLang("de");
    expect(t("common.files", { count: 1 })).toBe("1 Datei");
    expect(t("common.files", { count: 3 })).toBe("3 Dateien");
    expect(t("common.files", { count: 0 })).toBe("0 Dateien");
    setLang("en");
    expect(t("common.files", { count: 1 })).toBe("1 file");
    expect(t("common.files", { count: 3 })).toBe("3 files");
    expect(t("workspace.conflicts", { count: 2 })).toBe("2 conflicts");
  });

  it("has the same keys and plural shapes in both languages", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(de).sort());
    for (const k of Object.keys(de) as (keyof typeof de)[]) expect(typeof en[k]).toBe(typeof de[k]);
  });

  it("names the same shortcuts in both languages", () => {
    const shortcuts = (m: unknown) => (JSON.stringify(m).match(/⌘⇧?[^\s)·,]+/g) ?? []).sort();
    for (const k of Object.keys(de) as (keyof typeof de)[]) expect(shortcuts(en[k]), k).toEqual(shortcuts(de[k]));
  });
});
