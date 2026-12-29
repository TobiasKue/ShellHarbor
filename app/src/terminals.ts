// xterm instances live outside React: one per session for the whole app run.
// A view borrows the element and gives it back to the parking container on unmount,
// so switching tabs or layouts never loses terminal state.

import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { api } from "./api";
import { parseOsc7 } from "./lib/cwd";
import { classifyHyperlink } from "./lib/hyperlink";
import { DevUrlScanner, type DevUrl } from "./lib/devserver";
import { ProgramStatus } from "./lib/programStatus";
import { IS_WINDOWS, clipboardCombo, isLinkClick, windowsClipboardCombo } from "./lib/keys";
import { imagePasteKey, isImageOnly } from "./lib/imagePaste";
import { replaySize } from "./lib/replay";
import { pathsFromUriList, quotePath } from "./lib/shellQuote";
import { pasteBytes } from "./lib/pullRequest";

export const theme: ITheme = {
  background: "#0f1318",
  foreground: "#d8dee9",
  cursor: "#7cc4ff",
  cursorAccent: "#0f1318",
  selectionBackground: "#2d4a66",
  black: "#1b2129",
  red: "#ef6b73",
  green: "#9be39b",
  yellow: "#ffcc66",
  blue: "#7cc4ff",
  magenta: "#c7a0ff",
  cyan: "#6fe0d8",
  white: "#d8dee9",
  brightBlack: "#5c6773",
  brightRed: "#ff8a91",
  brightGreen: "#b6f0b6",
  brightYellow: "#ffd98a",
  brightBlue: "#a3d5ff",
  brightMagenta: "#d9bcff",
  brightCyan: "#9cefe9",
  brightWhite: "#ffffff",
};

export interface TermHooks {
  onOutput(id: number): void;
  onBell(id: number): void;
  onTitle(id: number, title: string): void;
  /** A program (e.g. Codex CLI) reported its state via OSC 7501, see `program`. */
  onProgramStatus(id: number): void;
  /** Program in the terminal: reporting agent and foreground process, as last polled. */
  programOf(id: number): { agent?: string; foreground: string | null };
  /** Return false to keep a key away from the terminal (app shortcut). */
  isAppShortcut(e: KeyboardEvent): boolean;
  /** ⌘-click (Ctrl-click off macOS) on something that looks like `path[:line[:col]]`. */
  onFileLink(id: number, path: string, line?: number, column?: number): void;
  /** ⌘-click (Ctrl-click off macOS) on a URL. */
  onUrl(id: number, uri: string): void;
  /** Local dev-server URLs printed by the terminal (also from the scrollback replay). */
  onDevUrls(id: number, urls: DevUrl[]): void;
}

// path, optionally :line[:col]; not preceded by a word char, ":" or "/" (so URLs stay URLs).
const PATH_RE = /(?<![\w:/.-])((?:~|\.{1,2})?\/?[\w@.+-]+(?:\/[\w@.+-]+)*\/?)(?::(\d+))?(?::(\d+))?/g;

/**
 * File and directory paths in a line of terminal output: a name with an extension
 * (`main.ts`), or anything with a slash (`src/lib`, `./build/`).
 */
export function findFileLinks(text: string) {
  const out: { index: number; length: number; path: string; line?: number; column?: number }[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    let path = m[1];
    let length = m[0].length;
    // Sentence punctuation after a path: "see src/lib." — the dot is not part of it.
    const trimmed = path.replace(/\.+$/, "");
    if (trimmed !== path && trimmed && !trimmed.endsWith("/")) {
      path = trimmed;
      length = path.length;
    }
    const name = path.replace(/\/$/, "").split("/").pop() ?? "";
    const isFile = /.\.[A-Za-z0-9]{1,8}$/.test(name);
    if (!isFile && !path.includes("/")) continue;
    if (/^v?\d+(\.\d+)+$/.test(path)) continue; // version numbers like 1.2.3
    if (!/[A-Za-z_]/.test(path)) continue; // 1/2, 2026/12/09
    out.push({
      index: m.index!,
      length,
      path,
      line: length === m[0].length && m[2] ? Number(m[2]) : undefined,
      column: length === m[0].length && m[3] ? Number(m[3]) : undefined,
    });
  }
  return out;
}

interface BufferLike {
  readonly length: number;
  getLine(y: number):
    | {
        readonly isWrapped: boolean;
        readonly length: number;
        getCell(x: number): { getChars(): string; getWidth(): number } | undefined;
      }
    | undefined;
}

/**
 * The logical line that row `y` (0-based) belongs to, joined across soft wraps, with the
 * cell (row, column) of every character so matches can be mapped back to the screen.
 */
export function logicalLine(buf: BufferLike, y: number) {
  let first = y;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  let last = y;
  while (last + 1 < buf.length && buf.getLine(last + 1)?.isWrapped) last++;
  let text = "";
  const cells: { x: number; y: number }[] = [];
  for (let row = first; row <= last; row++) {
    const line = buf.getLine(row);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue; // second half of a wide character
      const chars = cell.getChars() || " ";
      for (const ch of chars) {
        text += ch;
        cells.push({ x, y: row });
      }
    }
  }
  const end = text.trimEnd().length;
  return { text: text.slice(0, end), cells: cells.slice(0, end) };
}

export class TermHandle {
  readonly term: Terminal;
  readonly fit = new FitAddon();
  readonly search = new SearchAddon();
  readonly el: HTMLDivElement;
  private webgl: WebglAddon | null = null;
  private resizeTimer = 0;
  private lastSize = "";
  /**
   * While the scrollback replay carries the sizes it was written for (OSC 7502 from the
   * daemon): the terminal follows them instead of its container until the replay ends.
   */
  private replaying = false;
  /** Current directory reported by the shell (OSC 7), if any. */
  shellCwd: string | undefined;
  /** State reported by the program in this terminal (OSC 7501); the replay on attach restores it. */
  readonly program = new ProgramStatus();
  /** When the scrollback replay started: state changes right after it are history, not news. */
  readonly createdAt = Date.now();

  constructor(
    readonly id: number,
    hooks: TermHooks,
    fontSize: number,
  ) {
    this.el = document.createElement("div");
    this.el.className = "term-host";
    parking().appendChild(this.el);

    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: '"SF Mono", Menlo, Monaco, monospace',
      fontSize,
      lineHeight: 1.15,
      scrollback: 20000,
      theme,
      macOptionIsMeta: false, // German layout needs Option for @ [ ] { } | ~
      macOptionClickForcesSelection: true,
      cursorBlink: true,
      drawBoldTextInBrightColors: false,
      // Explicit OSC 8 links: same modifier click as other links, only web pages and files.
      linkHandler: {
        activate: (e, uri) => {
          const target = isLinkClick(e) ? classifyHyperlink(uri) : null;
          if (target?.kind === "url") hooks.onUrl(id, target.url);
          else if (target?.kind === "file") hooks.onFileLink(id, target.path);
        },
        // Needed for file:// links; classifyHyperlink drops every other scheme.
        allowNonHttpProtocols: true,
      },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    const unicode = new Unicode11Addon();
    this.term.loadAddon(unicode);
    this.term.unicode.activeVersion = "11";
    this.term.loadAddon(new WebLinksAddon((e, uri) => isLinkClick(e) && hooks.onUrl(id, uri)));
    this.term.open(this.el);
    // ⌘-click (Ctrl-click elsewhere) belongs to ShellHarbor: with mouse reporting on (Claude Code,
    // vim, htop) xterm would also send the click to the program, which then opens the link itself.
    // Listeners on the screen element run after xterm's link detection and before the reporting
    // handler on the outer element, so stopping here keeps the link and drops the report.
    const screen = this.term.element?.querySelector(".xterm-screen");
    for (const type of ["mousedown", "mouseup"] as const) {
      screen?.addEventListener(type, (ev) => {
        const e = ev as MouseEvent;
        if (!isLinkClick(e) || this.term.modes.mouseTrackingMode === "none") return;
        e.stopPropagation();
        e.preventDefault();
        if (type === "mousedown") this.term.focus();
      });
    }
    this.term.registerLinkProvider({
      provideLinks: (y, callback) => {
        const { text, cells } = logicalLine(this.term.buffer.active, y - 1);
        const links = findFileLinks(text)
          .map((l) => {
            const a = cells[l.index];
            const b = cells[l.index + l.length - 1];
            return {
              range: { start: { x: a.x + 1, y: a.y + 1 }, end: { x: b.x + 1, y: b.y + 1 } },
              text: text.slice(l.index, l.index + l.length),
              decorations: { underline: true, pointerCursor: true },
              activate: (e: MouseEvent) => isLinkClick(e) && hooks.onFileLink(id, l.path, l.line, l.column),
            };
          })
          .filter((l) => l.range.start.y <= y && l.range.end.y >= y);
        callback(links.length ? links : undefined);
      },
    });

    // Scrollback replay: output is applied at the size it was written for, so full-screen
    // programs such as Claude Code do not turn into a mix of old screens at another width.
    this.term.parser.registerOscHandler(7502, (data) => {
      const size = replaySize(data);
      if (size) {
        this.replaying = true;
        if (size.cols !== this.term.cols || size.rows !== this.term.rows) this.term.resize(size.cols, size.rows);
      } else if (data === "replayed" && this.replaying) {
        this.replaying = false;
        this.refit();
        // The program redraws at the size of this view.
        if (this.el.clientWidth > 0) this.sendSize();
      }
      return true;
    });
    this.term.parser.registerOscHandler(7501, (data) => {
      if (this.program.apply(data)) hooks.onProgramStatus(id);
      return true;
    });
    // Files dropped from the Finder or a file manager: their paths are typed in, quoted for the
    // shell, as in Terminal.app (Claude Code then attaches dropped images).
    const isFileDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    this.el.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      this.el.classList.add("is-drop-target");
    });
    this.el.addEventListener("dragleave", () => this.el.classList.remove("is-drop-target"));
    this.el.addEventListener("drop", (e) => {
      this.el.classList.remove("is-drop-target");
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const names = Array.from(e.dataTransfer!.files).map((f) => f.name);
      const fromList = pathsFromUriList(e.dataTransfer!.getData("text/uri-list"));
      void (fromList.length ? Promise.resolve(fromList) : api.droppedPaths().catch(() => [] as string[])).then(
        (paths) => {
          // The pasteboard may still hold an older drag: keep only paths of the files dropped now.
          const now = paths.filter((p) => names.includes(p.split(/[\\/]/).pop() ?? ""));
          if (!now.length) return;
          const windows = navigator.userAgent.includes("Windows");
          // Quoted for the program in the foreground (the shell, or e.g. Claude Code); names
          // that cannot be typed safely (control characters, % for cmd.exe) are left out.
          void api
            .listSessions()
            .then((all) => all.find((s) => s.id === id)?.foreground ?? null)
            .catch(() => null)
            .then((fg) => {
              const quoted = now.map((p) => quotePath(p, fg, windows)).filter((q) => q !== null);
              if (quoted.length) void api.writeSession(id, quoted.join(" ") + " ");
            });
          this.term.focus();
        },
      );
    });

    // The shell's directory after `cd`; the scrollback replay on attach restores it.
    this.term.parser.registerOscHandler(7, (data) => {
      const dir = parseOsc7(data);
      if (dir) this.shellCwd = dir;
      return true;
    });

    // An image in the clipboard: xterm would paste an empty text. Runs before its paste handler
    // (capture) for Ctrl+V and the context menu.
    if (IS_WINDOWS)
      this.el.addEventListener(
        "paste",
        (e) => {
          if (!isImageOnly(e.clipboardData)) return;
          e.preventDefault();
          e.stopPropagation();
          const key = imagePasteKey({
            ...hooks.programOf(id),
            bracketedPaste: this.term.modes.bracketedPasteMode,
          });
          if (key) void api.writeSession(id, key);
        },
        true,
      );

    this.term.attachCustomKeyEventHandler((e) => {
      const clip = clipboardCombo(e);
      if (clip) {
        if (e.type === "keydown") {
          e.preventDefault();
          if (clip === "copy") void navigator.clipboard?.writeText(this.term.getSelection()).catch(() => {});
          else
            void navigator.clipboard?.readText().then(
              (text) => this.term.paste(text),
              () => {},
            );
        }
        return false;
      }
      const plain = windowsClipboardCombo(e, this.term.hasSelection());
      // Not sent to the shell and not prevented: the webview then fires its own paste event,
      // which xterm handles like the paste of the context menu.
      if (plain === "paste") return false;
      if (plain === "copy") {
        if (e.type === "keydown") {
          e.preventDefault();
          void navigator.clipboard?.writeText(this.term.getSelection()).catch(() => {});
          // The next Ctrl+C interrupts the program again.
          this.term.clearSelection();
        }
        return false;
      }
      return !hooks.isAppShortcut(e);
    });
    this.term.onData((d) => void api.writeSession(id, d));
    this.term.onBinary((d) => void api.writeSession(id, d, true));
    this.term.onBell(() => hooks.onBell(id));
    this.term.onTitleChange((t) => hooks.onTitle(id, t));
    this.term.onResize(({ cols, rows }) => {
      if (this.replaying) return;
      const key = `${cols}x${rows}`;
      if (key === this.lastSize) return;
      this.lastSize = key;
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => void api.resizeSession(id, cols, rows), 40);
    });

    const decoder = new TextDecoder();
    const scanner = new DevUrlScanner();
    void api.attachSession(id, (bytes) => {
      this.term.write(bytes);
      hooks.onOutput(id);
      const urls = scanner.feed(decoder.decode(bytes, { stream: true }));
      if (urls.length) hooks.onDevUrls(id, urls);
    });
  }

  /** Called when the element is in a visible container. */
  show(container: HTMLElement) {
    if (this.el.parentElement !== container) container.appendChild(this.el);
    if (!this.webgl) {
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => {
          gl.dispose();
          this.webgl = null;
        });
        this.term.loadAddon(gl);
        this.webgl = gl;
      } catch {
        this.webgl = null; // DOM renderer fallback
      }
    }
    this.refit();
    // Another window may have resized the session while it showed it.
    if (this.el.clientWidth > 0 && !this.replaying) this.sendSize();
  }

  private sendSize() {
    const { cols, rows } = this.term;
    this.lastSize = `${cols}x${rows}`;
    void api.resizeSession(this.id, cols, rows).catch(() => {});
  }

  hide() {
    // WebKit allows only a few WebGL contexts: release it while hidden.
    this.webgl?.dispose();
    this.webgl = null;
    parking().appendChild(this.el);
  }

  refit() {
    if (this.replaying || !this.el.isConnected || this.el.clientWidth === 0) return;
    try {
      this.fit.fit();
    } catch {
      /* not measurable yet */
    }
  }

  setFontSize(px: number) {
    this.term.options.fontSize = px;
    this.refit();
  }

  dispose() {
    window.clearTimeout(this.resizeTimer);
    void api.detachSession(this.id).catch(() => {});
    this.term.dispose();
    this.el.remove();
  }
}

function parking(): HTMLElement {
  return document.getElementById("term-parking")!;
}

const handles = new Map<number, TermHandle>();
let hooks: TermHooks | null = null;
let fontSize = 13;

export function configureTerminals(h: TermHooks, size: number) {
  hooks = h;
  fontSize = size;
}

export function getTerm(id: number): TermHandle {
  let h = handles.get(id);
  if (!h) {
    h = new TermHandle(id, hooks!, fontSize);
    handles.set(id, h);
  }
  return h;
}

export function peekTerm(id: number): TermHandle | undefined {
  return handles.get(id);
}

/** Focus a session's terminal once the view that shows it has rendered (e.g. after a sidebar click). */
export function focusTerminal(id: number) {
  requestAnimationFrame(() => requestAnimationFrame(() => handles.get(id)?.term.focus()));
}

export function disposeTerm(id: number) {
  handles.get(id)?.dispose();
  handles.delete(id);
}

export function setAllFontSize(px: number) {
  fontSize = px;
  handles.forEach((h) => h.setFontSize(px));
}

/**
 * Types `text` into a terminal as a paste, without Enter (the user reviews and sends it). A
 * terminal not shown in this window has no xterm here; Claude Code always turns bracketed paste
 * on, so it is assumed then.
 */
export function typeIntoSession(id: number, text: string) {
  const bracketed = peekTerm(id)?.term.modes.bracketedPasteMode ?? true;
  return api.writeSession(id, pasteBytes(text, bracketed));
}
