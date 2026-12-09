// Monaco models for files on disk, shared by editor, diff and merge views so an
// edit in one view is the same unsaved text everywhere.

import { api, errorText } from "./api";
import { languageFor, monaco } from "./monaco";
import { setDirty, useFiles } from "./files";
import { t } from "./i18n";

export interface Doc {
  path: string;
  model: monaco.editor.ITextModel;
  mtime: number;
  savedVersion: number;
  /** Viewer keys that show this doc, for the dirty markers. */
  keys: Set<string>;
}

export type DocResult = { doc: Doc } | { message: string };

const docs = new Map<string, Doc>();

function markDirty(doc: Doc) {
  const dirty = doc.model.getAlternativeVersionId() !== doc.savedVersion;
  doc.keys.forEach((k) => setDirty(k, dirty));
}

export async function openDoc(path: string, viewerKey: string): Promise<DocResult> {
  let doc = docs.get(path);
  if (!doc) {
    let file;
    try {
      file = await api.readFile(path);
    } catch (e) {
      return { message: errorText(e) };
    }
    if (file.binary) return { message: t("viewer.binary") };
    if (file.tooLarge) return { message: t("viewer.tooLarge", { size: Math.round(file.size / 1024 / 1024) }) };
    doc = docs.get(path); // opened concurrently?
    if (!doc) {
      const uri = monaco.Uri.file(path);
      const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(file.content, languageFor(path), uri);
      const d: Doc = { path, model, mtime: file.mtime, savedVersion: model.getAlternativeVersionId(), keys: new Set() };
      model.onDidChangeContent(() => markDirty(d));
      docs.set(path, d);
      doc = d;
    }
  }
  doc.keys.add(viewerKey);
  return { doc };
}

export function releaseDoc(path: string, viewerKey: string) {
  const doc = docs.get(path);
  if (!doc) return;
  doc.keys.delete(viewerKey);
  // Keep models with unsaved edits; others are cheap to reload.
  if (doc.keys.size === 0 && doc.model.getAlternativeVersionId() === doc.savedVersion) {
    doc.model.dispose();
    docs.delete(path);
  }
}

export function isDirty(doc: Doc) {
  return doc.model.getAlternativeVersionId() !== doc.savedVersion;
}

export async function saveDoc(doc: Doc) {
  const mtime = await api.writeFile(doc.path, doc.model.getValue());
  doc.mtime = mtime;
  doc.savedVersion = doc.model.getAlternativeVersionId();
  markDirty(doc);
}

/** Checks the disk: reloads silently if unchanged here, else reports a conflict. */
export async function checkDisk(doc: Doc): Promise<"same" | "reloaded" | "conflict" | "deleted"> {
  const mtime = await api.fileMtime(doc.path).catch(() => null);
  if (mtime === null) return "deleted";
  if (mtime === doc.mtime) return "same";
  if (isDirty(doc)) return "conflict";
  await reloadDoc(doc);
  return "reloaded";
}

export async function reloadDoc(doc: Doc) {
  const file = await api.readFile(doc.path);
  doc.mtime = file.mtime;
  if (file.content !== doc.model.getValue()) {
    // Keeps undo history, unlike setValue.
    doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: file.content }], () => null);
  }
  doc.savedVersion = doc.model.getAlternativeVersionId();
  markDirty(doc);
}

export function anyDirty(): boolean {
  return Object.values(useFiles.getState().dirty).some(Boolean);
}
