// Review comments of the worktree's pull request on Gitea, in the Review tab: grouped by file and
// line, a click opens the file at the line, outdated and resolved ones are marked. "Send to
// Claude" types the open ones into the worktree's Claude terminal without pressing Enter.
// Read only towards Gitea.
import { useCallback, useEffect, useState } from "react";
import { api, errorText, type PullComments } from "./api";
import { openFile } from "./files";
import { openForgePage, useForge } from "./integrations";
import { commentsSummary, groupComments, openComments, pickClaudeSession } from "./lib/pullRequest";
import { activateSession, findWorktree, sessionsOf, showError, showInfo, useStore } from "./store";
import { typeIntoSession } from "./terminals";
import { t } from "./i18n";

export function ReviewComments({ root }: { root: string }) {
  const branch = useStore((s) => findWorktree(root, s)?.wt.branch ?? null);
  const pr = useForge((s) => s.info[root]?.pr ?? null);
  const [data, setData] = useState<PullComments | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Reload when the pull request or its number of review comments changes.
  const key = pr && branch ? `${pr.number}:${pr.reviewComments}:${pr.reviews}` : null;
  const load = useCallback(() => {
    if (!branch) return;
    setLoading(true);
    api
      .giteaReviewComments(root, branch)
      .then((d) => (setData(d), setError(null)))
      .catch((e) => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [root, branch]);

  useEffect(() => {
    setData(null);
    if (key) load();
  }, [key, load]);

  if (!pr || !branch) return null;
  const comments = data?.comments ?? [];
  const open = openComments(comments);

  const send = () => {
    const s = useStore.getState();
    const id = pickClaudeSession(
      sessionsOf(root, s).map((x) => x.id),
      s.agents,
      s.activeSession[root],
    );
    if (id === null) return showError(t("prc.noClaude"));
    typeIntoSession(id, commentsSummary(pr.number, open)).then(() => {
      activateSession(id);
      showInfo(t("prc.sent", { count: open.length }));
    }, showError);
  };

  return (
    <div className="change-group pr-comments">
      <div className="group-head">
        <span
          className="pr-comments-title"
          title={t("forge.openPr")}
          onClick={() => openForgePage(root, data?.url ?? pr.url)}
        >
          {t("prc.title", { number: pr.number })}
        </span>{" "}
        <span className="row-meta">{comments.length}</span>
        <span className="row-actions pr-comments-actions">
          <button className="icon-btn" title={t("prc.reload")} disabled={loading} onClick={load}>
            ↻
          </button>
          <button className="pr-send" disabled={!open.length} title={t("prc.sendTitle")} onClick={send}>
            {t("prc.send")}
          </button>
        </span>
      </div>
      {error && <p className="form-error">{error}</p>}
      {data && !comments.length && <p className="empty-hint">{t("prc.none")}</p>}
      {groupComments(comments).map((f) => (
        <div key={f.path} className="hit-group">
          <div className="hit-file" title={f.path}>
            {f.path.split("/").pop()} <span className="row-meta">{f.path.slice(0, f.path.lastIndexOf("/"))}</span>
          </div>
          {f.lines.map((l) => (
            <div key={`${l.line}:${l.oldSide}`} className="pr-comment-line">
              {l.comments.map((c, i) => (
                <div
                  key={c.id}
                  className={`row pr-comment ${c.outdated ? "is-outdated" : ""} ${c.resolved ? "is-resolved" : ""}`}
                  onClick={() => openFile(root, `${root}/${c.path}`, c.line || undefined)}
                  title={`${c.path}:${c.line}${c.oldSide ? ` (${t("prc.oldSide")})` : ""}\n${c.author}\n\n${c.body}`}
                >
                  <span className="hit-line">{i === 0 ? `${l.oldSide ? "−" : ""}${l.line}` : ""}</span>
                  <span className="pr-comment-body">
                    <span className="pr-comment-author">{c.author}</span> {c.body}
                  </span>
                  {c.outdated && <span className="pr-tag">{t("prc.outdated")}</span>}
                  {c.resolved && <span className="pr-tag">{t("prc.resolved")}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
