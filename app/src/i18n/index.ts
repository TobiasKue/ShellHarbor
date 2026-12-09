// Small home-made i18n: German and English, picked from the system language.
//
// The language is fixed for the lifetime of the page: components read texts via `t()` while
// rendering, so a later language switcher sets the override (`LANG_KEY`) and reloads.

import { de } from "./de";
import { en } from "./en";
import type { Message, MessageKey, Messages, Params } from "./types";
import { keyLabel } from "../lib/keys";

export type { MessageKey } from "./types";
export type Lang = "de" | "en";

const LOCALES: Record<Lang, Messages> = { de, en };

/** localStorage key that overrides the system language ("de" or "en"). */
export const LANG_KEY = "harbor.lang";

/** German if the first preferred language is German (or the override says so), else English. */
export function pickLang(languages: readonly string[], override?: string | null): Lang {
  if (override === "de" || override === "en") return override;
  return languages[0]?.toLowerCase().startsWith("de") ? "de" : "en";
}

function detect(): Lang {
  let override: string | null = null;
  try {
    override = globalThis.localStorage?.getItem(LANG_KEY) ?? null;
  } catch {
    /* storage not available */
  }
  const nav = globalThis.navigator;
  const languages = nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : [];
  return pickLang(languages, override);
}

let lang: Lang = detect();
let plurals = new Intl.PluralRules(lang);
if (typeof document !== "undefined") document.documentElement.lang = lang;

export function getLang(): Lang {
  return lang;
}

/** Changes the language for texts read from now on (tests; already rendered text stays). */
export function setLang(next: Lang) {
  lang = next;
  plurals = new Intl.PluralRules(next);
  if (typeof document !== "undefined") document.documentElement.lang = next;
}

/** Fills `{name}` placeholders; unknown ones stay as they are. */
export function format(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

function select(msg: Message, params?: Params): string {
  if (typeof msg === "string") return msg;
  const count = Number(params?.count ?? 0);
  return plurals.select(count) === "one" ? msg.one : msg.other;
}

/** The text for `key` in the current language; plural messages use `params.count`. Shortcut
 * labels are written with ⌘ and shown in the platform's form (Ctrl+Shift+… off macOS). */
export function t(key: MessageKey, params?: Params): string {
  return keyLabel(format(select(LOCALES[lang][key], params), params));
}
