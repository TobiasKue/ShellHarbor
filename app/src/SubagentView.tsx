// Live, read-only transcript of a Claude Code subagent in a dock tab (`sub:<session>:<agent>`).
// Subagents run inside the claude process without a terminal, so this reads their transcript.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { api, errorText } from "./api";
import { t } from "./i18n";
import { openUrl } from "./openUrl";
import { subagentsOf, useSubagents, watchSession } from "./subagents";
import { useLayout } from "./layout";
import { addEntries, elapsedMs, formatElapsed, isFinished, markFinal, parseSubTab, type Item } from "./lib/subagents";
import type { SubagentInfo } from "./api";

const LIVE_MS = 1000;
const QUIET_MS = 5000;

/** Status dot class of a subagent: running, done, or stale (quiet without a finish mark). */
export function subDot(a: SubagentInfo | undefined): string {
  if (!a) return "idle";
  return a.status === "running" ? "busy" : a.status === "done" ? "done" : "idle";
}

export function subStatusText(a: SubagentInfo | undefined): string {
  if (!a) return t("sub.unknown");
  return t(a.status === "running" ? "sub.running" : a.status === "done" ? "sub.done" : "sub.stale");
}

/** Re-renders every `ms` so elapsed times move. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

export function useSubagent(tab: string): SubagentInfo | undefined {
  const ref = parseSubTab(tab);
  return useSubagents((s) => subagentsOf(s, ref?.sessionId).find((a) => a.agentId === ref?.agentId));
}

export function SubTabLabel({ tab }: { tab: string }) {
  const info = useSubagent(tab);
  const title = useLayout((s) => s.subs?.[tab]?.title);
  const label = info?.description || title || t("sub.title");
  return (
    <span className="tab-inner" title={`${label} · ${subStatusText(info)}`}>
      <span className={`dot dot-${subDot(info)}`} />
      <span className="tab-label">⧉ {label}</span>
    </span>
  );
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(
    () =>
      // No images: they would load from the network.
      DOMPurify.sanitize(marked.parse(text, { gfm: true, async: false }), {
        FORBID_TAGS: ["img", "picture", "video", "audio", "iframe", "style"],
      }),
    [text],
  );
  return <div className="sub-md markdown-body" dangerouslySetInnerHTML={{ __html: html }} />;
}

function ToolRow({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  const state = !item.result ? "pending" : item.result.error ? "error" : "ok";
  return (
    <details className={`sub-tool sub-tool-${state}`}>
      <summary>
        <span className="sub-tool-mark">{state === "pending" ? "…" : state === "error" ? "✗" : "✓"}</span>
        <span className="sub-tool-name">{item.name}</span>
        <span className="sub-tool-arg">{item.arg}</span>
      </summary>
      <div className="sub-tool-body">
        <div className="sub-tool-head">{t("sub.input")}</div>
        <pre>{item.input}</pre>
        {item.result && (
          <>
            <div className="sub-tool-head">
              {t("sub.result")}
              {item.result.truncated && <span className="sub-cut"> · {t("sub.truncated")}</span>}
            </div>
            <pre>{item.result.text || "—"}</pre>
          </>
        )}
      </div>
    </details>
  );
}

function ItemView({ item }: { item: Item }) {
  if (item.kind === "tool") return <ToolRow item={item} />;
  if (item.kind === "prompt")
    return (
      <div className="sub-prompt">
        <div className="sub-label">{t("sub.prompt")}</div>
        <Markdown text={item.text} />
      </div>
    );
  return (
    <div className={item.final ? "sub-final" : "sub-text"}>
      {item.final && <div className="sub-label">{t("sub.final")}</div>}
      <Markdown text={item.text} />
    </div>
  );
}

export function SubagentPanel({ tab }: { tab: string }) {
  const ref = parseSubTab(tab);
  const sessionId = ref?.sessionId ?? "";
  const agentId = ref?.agentId ?? "";
  const info = useSubagent(tab);
  const title = useLayout((s) => s.subs?.[tab]?.title);
  const finished = info ? isFinished(info) : false;
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  const finishedRef = useRef(finished);
  finishedRef.current = finished;
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const now = useNow(1000);

  useEffect(() => (sessionId ? watchSession(sessionId) : undefined), [sessionId]);

  useEffect(() => {
    if (!sessionId || !agentId) return;
    let live = true;
    let offset = 0;
    let timer = 0;
    setItems([]);
    const step = async () => {
      try {
        let more = true;
        while (more && live) {
          const c = await api.claudeSubagentRead(sessionId, agentId, offset);
          if (!live) return;
          offset = c.offset;
          if (c.reset || c.entries.length) setItems((prev) => addEntries(c.reset ? [] : prev, c.entries));
          more = c.more;
        }
        setError(null);
      } catch (e) {
        if (live) setError(errorText(e));
      }
      if (live) timer = window.setTimeout(() => void step(), finishedRef.current ? QUIET_MS : LIVE_MS);
    };
    void step();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [sessionId, agentId]);

  const shown = useMemo(() => markFinal(items, finished), [items, finished]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (/^https?:/i.test(href)) openUrl(href);
  };

  return (
    <div className="sub-view">
      <div className="sub-head">
        <span className={`dot dot-${subDot(info)}`} />
        <span className="sub-head-title">{info?.description || title || t("sub.title")}</span>
        {info?.agentType && <span className="sub-type">{info.agentType}</span>}
        <span className="sub-head-meta">
          {subStatusText(info)}
          {info && ` · ${formatElapsed(elapsedMs(info, now))}`}
        </span>
        <span className="sub-readonly">{t("sub.readOnly")}</span>
      </div>
      <div
        className="sub-scroll"
        ref={scroller}
        onClick={onClick}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
        }}
      >
        {error && <div className="preview-error">{t("sub.notFound", { error })}</div>}
        {!error && !shown.length && <p className="empty-hint">{t("sub.empty")}</p>}
        {shown.map((x, i) => (
          <ItemView key={i} item={x} />
        ))}
        {!finished && shown.length > 0 && <div className="sub-live">{t("sub.live")}</div>}
      </div>
    </div>
  );
}
