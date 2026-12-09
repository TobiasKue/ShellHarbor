// Browser tabs. In the app each tab is a native child webview of the window that shows it
// (src-tauri/src/browser.rs); it is laid over the slot element of its tab. With several
// windows only the owning window (windows.ts) has a slot and talks to the webview; another
// window shows a hint, and "Show here" moves the webview over instead of creating it twice. Native webviews sit above all HTML, so they are hidden while a tab is dragged or a
// palette, dialog or menu is open. In the browser mock (`npm run dev:web`) iframes in a fixed
// layer stand in for them (moving an iframe in the DOM would reload it).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { api, errorText, type WebNav, type WebRect } from "./api";
import { openUrl } from "./openUrl";
import { setWebUrl, useLayout } from "./layout";
import { useStore } from "./store";
import { t } from "./i18n";
import { Elsewhere } from "./Elsewhere";
import { isMine } from "./lib/windows";
import { LABEL, listenHere, native as nativeApp, useOwnsTab, useWindows } from "./windows";

/** Real app (native webviews) or browser mock (iframes)? */
const native = nativeApp;

type Rect = { left: number; top: number; width: number; height: number };

const slots = new Map<string, HTMLElement>();

interface WebState {
  rects: Record<string, Rect>;
  titles: Record<string, string>;
  /** Something HTML lies over the content area (drag, palette, dialog, menu). */
  covered: boolean;
}
const useWeb = create<WebState>(() => ({ rects: {}, titles: {}, covered: false }));

function syncRects() {
  const rects: Record<string, Rect> = {};
  for (const [id, el] of slots) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) rects[id] = { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  const prev = useWeb.getState().rects;
  const same =
    Object.keys(prev).length === Object.keys(rects).length &&
    Object.entries(rects).every(([k, r]) => {
      const p = prev[k];
      return p && p.left === r.left && p.top === r.top && p.width === r.width && p.height === r.height;
    });
  if (!same) useWeb.setState({ rects });
}

let frame = 0;
function scheduleSync() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(syncRects);
}
useLayout.subscribe(scheduleSync);
window.addEventListener("resize", scheduleSync);

export function normalizeUrl(input: string): string {
  const t = input.trim();
  if (!t) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^(localhost|127\.0\.0\.1):\d/.test(t)) return t;
  return /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(t) ? `http://${t}` : `https://${t}`;
}

export function webLabel(url: string | undefined, title: string | undefined): string {
  if (title) return title;
  if (!url) return "Browser";
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function useWebTitle(id: string): string {
  const url = useLayout((s) => s.web[id]?.url);
  const title = useWeb((s) => s.titles[id]);
  return webLabel(url, title);
}

// ---------- native webviews ----------

/** What the backend has for each created webview; commands per tab run in order. */
/** `failed`: URL the backend refused; not retried until the address changes. */
const created = new Map<string, { bounds: string; visible: boolean; failed?: string }>();
const queues = new Map<string, Promise<void>>();

function enqueue(id: string, fn: () => Promise<void>) {
  const next = (queues.get(id) ?? Promise.resolve()).then(fn).catch((e) => {
    useStore.setState({ error: errorText(e) });
  });
  queues.set(id, next);
}

const toRect = (r: Rect): WebRect => ({
  x: r.left,
  y: r.top,
  width: r.width,
  height: r.height,
  pageHeight: window.innerHeight,
});

/** Brings the backend in line with layout, slot positions and overlays. */
function reconcileNative(
  web: Record<string, { url: string }>,
  rects: Record<string, Rect>,
  hidden: boolean,
  owners: Record<string, string>,
) {
  for (const [id, w] of Object.entries(web)) {
    if (!isMine(owners, `web:${id}`, LABEL)) {
      // Another window shows (and may have moved over) this webview: hands off.
      created.delete(id);
      continue;
    }
    const r = rects[id];
    const show = !!r && !hidden;
    const bounds = r ? JSON.stringify(toRect(r)) : "";
    const c = created.get(id);
    if (!c || c.failed) {
      if (!show || !w.url || c?.failed === w.url) continue;
      created.set(id, { bounds, visible: true });
      enqueue(id, async () => {
        try {
          await api.webOpen(id, w.url, toRect(r));
          // After a page reload the webview may still exist, hidden.
          await api.webVisible(id, true);
        } catch (e) {
          created.set(id, { bounds: "", visible: false, failed: w.url });
          throw e;
        }
      });
      continue;
    }
    if (show && c.bounds !== bounds) {
      c.bounds = bounds;
      enqueue(id, () => api.webBounds(id, toRect(r)));
    }
    if (show !== c.visible) {
      c.visible = show;
      enqueue(id, () => api.webVisible(id, show));
    }
  }
  for (const id of [...created.keys()]) {
    if (web[id]) continue;
    created.delete(id);
    enqueue(id, () => api.webClose(id));
    queues.delete(id);
  }
}

/** Sends every tab's bounds again: the native views can move under us (full screen, window resize). */
function resendBounds() {
  const rects = useWeb.getState().rects;
  for (const [id, c] of created) {
    const r = rects[id];
    if (!r || c.failed || !c.visible) continue;
    c.bounds = JSON.stringify(toRect(r));
    enqueue(id, () => api.webBounds(id, toRect(r)));
  }
}
let settle = 0;
window.addEventListener("resize", () => {
  clearTimeout(settle);
  settle = window.setTimeout(resendBounds, 300);
});

function checkCovered() {
  const covered =
    document.body.classList.contains("is-dragging") || !!document.querySelector(".modal-backdrop, .context-menu");
  if (covered !== useWeb.getState().covered) useWeb.setState({ covered });
}

function onNav(nav: WebNav) {
  const cur = useLayout.getState().web[nav.id]?.url;
  if (nav.url && nav.url !== "about:blank" && nav.url !== cur) {
    setWebUrl(nav.id, nav.url);
    // A new page without its own title must not keep the old one.
    useWeb.setState((s) => {
      const titles = { ...s.titles };
      delete titles[nav.id];
      return { titles };
    });
  }
  if (nav.title) useWeb.setState((s) => ({ titles: { ...s.titles, [nav.id]: nav.title! } }));
}

function NativeWebLayer() {
  const web = useLayout((s) => s.web);
  const dragging = useLayout((s) => !!s.dragging);
  const rects = useWeb((s) => s.rects);
  const covered = useWeb((s) => s.covered);
  const owners = useWindows((s) => s.owners);
  const ready = useWindows((s) => s.ready);

  useEffect(() => {
    if (ready) reconcileNative(web, rects, dragging || covered, owners);
  }, [web, rects, dragging, covered, owners, ready]);

  useEffect(() => {
    let pending = 0;
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(checkCovered);
    });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    checkCovered();
    const unsubs = [listenHere<WebNav>("web-nav", (e) => onNav(e.payload))];
    return () => {
      mo.disconnect();
      cancelAnimationFrame(pending);
      unsubs.forEach((u) => void u.then((f) => f()));
    };
  }, []);
  return null;
}

// ---------- iframe fallback (browser mock) ----------

const frames = new Map<string, HTMLIFrameElement>();
/** URL each iframe was created with; later navigation goes through the DOM, not React. */
const initialSrc = new Map<string, string>();

function FrameLayer() {
  const web = useLayout((s) => s.web);
  const rects = useWeb((s) => s.rects);
  return (
    <div id="web-layer">
      {Object.entries(web).map(([id, w]) => {
        if (!initialSrc.has(id) && w.url) initialSrc.set(id, w.url);
        const r = rects[id];
        const src = initialSrc.get(id);
        if (!src) return null;
        return (
          <iframe
            key={id}
            title={id}
            src={src}
            ref={(el) => {
              if (el) frames.set(id, el);
              else frames.delete(id);
            }}
            style={r ? { left: r.left, top: r.top, width: r.width, height: r.height } : { display: "none" }}
          />
        );
      })}
    </div>
  );
}

function frameHistory(id: string, action: "back" | "forward" | "reload") {
  const f = frames.get(id);
  try {
    if (action === "reload") f!.contentWindow!.location.reload();
    else if (action === "back") f?.contentWindow?.history.back();
    else f?.contentWindow?.history.forward();
  } catch {
    /* cross-origin: history is not reachable */
    if (action === "reload" && f) f.src = f.src;
  }
}

// ---------- shared ----------

function navigate(id: string, url: string) {
  if (!url) return;
  setWebUrl(id, url);
  useWeb.setState((s) => {
    const titles = { ...s.titles };
    delete titles[id];
    return { titles };
  });
  if (!native) {
    const f = frames.get(id);
    if (f) f.src = url;
    return;
  }
  const c = created.get(id);
  // Not created yet (or failed): the layer creates it with the new URL.
  if (c?.failed) created.delete(id);
  else if (c) enqueue(id, () => api.webNavigate(id, url));
}

function history(id: string, action: "back" | "forward" | "reload") {
  if (!native) return frameHistory(id, action);
  if (created.get(id) && !created.get(id)?.failed) enqueue(id, () => api.webHistory(id, action));
}

/** The visible part of a browser tab: toolbar plus the slot the page is laid over. */
export function WebPanel({ id }: { id: string }) {
  const url = useLayout((s) => s.web[id]?.url ?? "");
  const [address, setAddress] = useState(url);
  const mine = useOwnsTab(`web:${id}`);
  useEffect(() => setAddress(url), [url]);

  return (
    <section className="web-panel">
      <form
        className="viewer-toolbar web-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(id, normalizeUrl(address));
        }}
      >
        <button type="button" title={t("web.back")} onClick={() => history(id, "back")}>
          ←
        </button>
        <button type="button" title={t("web.forward")} onClick={() => history(id, "forward")}>
          →
        </button>
        <button type="button" title={t("web.reload")} onClick={() => history(id, "reload")}>
          ⟳
        </button>
        <input
          className="web-address"
          value={address}
          autoFocus={!url}
          placeholder={t("web.address")}
          spellCheck={false}
          onChange={(e) => setAddress(e.target.value)}
        />
        <button type="button" disabled={!url} onClick={() => openUrl(url)} title={t("web.openExternalTitle")}>
          <span className="web-icon">↗</span>
          <span className="web-btn-text">{t("web.openExternal")}</span>
        </button>
      </form>
      {mine ? <WebSlot id={id} empty={!url} /> : <Elsewhere tabKey={`web:${id}`} />}
    </section>
  );
}

/** Where the page is laid over; only in the window that owns the tab. */
function WebSlot({ id, empty }: { id: string; empty: boolean }) {
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = slotRef.current!;
    slots.set(id, el);
    syncRects();
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (slots.get(id) === el) slots.delete(id);
      scheduleSync();
    };
  }, [id]);
  return (
    <div className="web-slot" ref={slotRef}>
      {empty && <div className="viewer-message">{t("web.enterAddress")}</div>}
    </div>
  );
}

/** All browser pages of all worktrees; each sits over its slot or is hidden. */
export function WebLayer() {
  return native ? <NativeWebLayer /> : <FrameLayer />;
}
