// "New worktree from Jira ticket": search issues (own open ones first), pick one, adjust the
// proposed branch, then create the worktree with the same git helpers as the new-worktree dialog.
// Optionally saves the ticket as `.shellharbor/ticket-<KEY>.md` in the new worktree (committing it
// is up to the user) and starts Claude Code there with a prompt naming the ticket.
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "./api";
import { jiraApi, jiraReady, useJira } from "./jira";
import { claudePrompt, statusTone, ticketBranch, validBranch, type JiraIssue } from "./lib/jira";
import { quoteText } from "./lib/shellQuote";
import { newSession, refreshWorktrees, renameSession, selectWorktree, showError, useStore } from "./store";
import { t } from "./i18n";
import "./jira.css";

const close = () => useJira.setState({ dialog: null });

/** Opens the dialog for a project (palette, project context menu). */
export function openTicketWorktree(projectId: string) {
  useJira.setState({ dialog: projectId });
}

export function TicketWorktreeHost() {
  const projectId = useJira((s) => s.dialog);
  return projectId ? <TicketWorktreeDialog projectId={projectId} /> : null;
}

function TicketWorktreeDialog({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId));
  const ready = useJira((s) => jiraReady(s));
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<JiraIssue[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<JiraIssue | null>(null);
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState<string | null>(null);
  const [saveTicket, setSaveTicket] = useState(true);
  const [startClaude, setStartClaude] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!ready || picked) return;
    const n = ++seq.current;
    setSearching(true);
    const timer = window.setTimeout(
      () =>
        void jiraApi
          .search(query)
          .then((list) => n === seq.current && (setResults(list), setIndex(0), setError(null)))
          .catch((e) => n === seq.current && (setResults([]), setError(errorText(e))))
          .finally(() => n === seq.current && setSearching(false)),
      query ? 300 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [query, ready, picked]);

  useEffect(() => {
    if (!project) return;
    void api
      .worktreeDefaults(project.path)
      .then((d) => setBase(d.base ?? useStore.getState().worktrees[project.id]?.[0]?.branch ?? null))
      .catch(() => {});
  }, [project]);

  if (!project) return null;

  const pick = (issue: JiraIssue) => {
    setPicked(issue);
    setBranch(ticketBranch(issue.key, issue.summary));
    setError(null);
  };

  async function create() {
    if (!project || !picked || !validBranch(branch.trim())) return;
    setBusy(true);
    setError(null);
    const name = branch.trim();
    try {
      const path = await api.suggestWorktreePath(project.path, name);
      await api.addWorktree(project.path, path, name, true, base);
      await refreshWorktrees(project);
      const created = useStore.getState().worktrees[project.id]?.find((w) => w.branch === name);
      const wtPath = created?.path ?? path;
      selectWorktree(wtPath);
      let file: string | null = null;
      if (saveTicket) {
        try {
          file = (await jiraApi.ticketFile(picked.site, picked.key, wtPath)).path;
        } catch (e) {
          showError(e);
        }
      }
      const x = await newSession(wtPath, project.id);
      if (x && startClaude) {
        await renameSession(x.id, picked.key);
        // Quoted for the shell the new terminal runs; with the ticket file the title stays out.
        const prompt = claudePrompt(picked.key, picked.summary, file);
        await api.writeSession(x.id, `claude ${quoteText(prompt, x.foreground)}\r`);
      }
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const shown = results ?? [];
  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setIndex((i) => Math.min(i + 1, shown.length - 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setIndex((i) => Math.max(i - 1, 0)));
    else if (e.key === "Enter" && shown[index]) (e.preventDefault(), pick(shown[index]));
  };

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <form
        className="modal ticket-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => (e.preventDefault(), void create())}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), close())}
      >
        <h2>{t("jira.dialogTitle", { project: project.name })}</h2>
        {!ready ? (
          <p className="commands-hint">{t("jira.noSite")}</p>
        ) : !picked ? (
          <>
            <input
              autoFocus
              value={query}
              placeholder={t("jira.searchPlaceholder")}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKey}
              spellCheck={false}
            />
            <div className="ticket-results">
              {results === null || (searching && !shown.length) ? (
                <p className="empty-hint">{t("jira.searching")}</p>
              ) : !shown.length ? (
                <p className="empty-hint">{t("jira.noResults")}</p>
              ) : (
                shown.map((x, i) => (
                  <button
                    type="button"
                    key={`${x.site} ${x.key}`}
                    className={`ticket-result ${i === index ? "is-active" : ""}`}
                    onMouseEnter={() => setIndex(i)}
                    onClick={() => pick(x)}
                    title={x.url}
                  >
                    <span className={`ticket-result-key ticket-${statusTone(x.category)}`}>
                      <span className="ticket-dot" />
                      {x.key}
                    </span>
                    <span className="ticket-result-summary">{x.summary}</span>
                    <span className="ticket-result-meta">
                      {x.status}
                      {x.assignee ? ` · ${x.assignee.displayName}` : ""}
                    </span>
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <div className="ticket-picked">
              <span className={`ticket-result-key ticket-${statusTone(picked.category)}`}>
                <span className="ticket-dot" />
                {picked.key}
              </span>
              <span className="ticket-result-summary">{picked.summary}</span>
            </div>
            <label>
              {t("jira.branch")}
              <input autoFocus value={branch} onChange={(e) => setBranch(e.target.value)} spellCheck={false} />
            </label>
            {base && <p className="commands-hint">{t("jira.fromBase", { base })}</p>}
            <label className="check">
              <input type="checkbox" checked={saveTicket} onChange={(e) => setSaveTicket(e.target.checked)} />
              {t("jira.saveTicket", { path: `.shellharbor/ticket-${picked.key}.md` })}
            </label>
            <label className="check">
              <input type="checkbox" checked={startClaude} onChange={(e) => setStartClaude(e.target.checked)} />
              {t("jira.startClaude")}
            </label>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          {picked && (
            <button type="button" onClick={() => (setPicked(null), setError(null))} disabled={busy}>
              {t("jira.otherTicket")}
            </button>
          )}
          <button type="button" onClick={close}>
            {t("common.cancel")}
          </button>
          {picked && (
            <button type="submit" className="primary" disabled={busy || !validBranch(branch.trim())}>
              {busy ? t("jira.creating") : t("jira.create")}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
