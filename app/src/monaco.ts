// Monaco with its language workers, set up once.
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/languages/features/json/json.worker?worker";
import CssWorker from "monaco-editor/languages/features/css/css.worker?worker";
import HtmlWorker from "monaco-editor/languages/features/html/html.worker?worker";
import TsWorker from "monaco-editor/languages/features/typescript/ts.worker?worker";

(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new CssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") return new HtmlWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};

monaco.editor.defineTheme("harbor-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#0f1318",
    "editor.lineHighlightBackground": "#161c23",
    "editorGutter.background": "#0f1318",
    "editorLineNumber.foreground": "#3d4753",
    "editorLineNumber.activeForeground": "#8a96a5",
    "editor.selectionBackground": "#2d4a66",
    "editorWidget.background": "#151a21",
    "diffEditor.insertedTextBackground": "#2f6b3a55",
    "diffEditor.removedTextBackground": "#7a2f3755",
    "diffEditor.insertedLineBackground": "#1f3d2633",
    "diffEditor.removedLineBackground": "#4a1f2433",
  },
});

// Plain syntax highlighting is enough; no squiggles for code outside a project setup.
monaco.typescript.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });

export { monaco };

export function languageFor(path: string): string {
  const name = path.split("/").pop()!.toLowerCase();
  const special: Record<string, string> = { dockerfile: "dockerfile", makefile: "plaintext", "cargo.lock": "ini" };
  if (special[name]) return special[name];
  const ext = name.includes(".") ? "." + name.split(".").pop() : "";
  const lang = monaco.languages.getLanguages().find((l) => l.extensions?.includes(ext) || l.filenames?.includes(name));
  return lang?.id ?? "plaintext";
}

export const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: "harbor-dark",
  automaticLayout: true,
  fontFamily: '"SF Mono", Menlo, Monaco, monospace',
  fontSize: 13,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderWhitespace: "selection",
  smoothScrolling: true,
  stickyScroll: { enabled: true },
  bracketPairColorization: { enabled: true },
};
