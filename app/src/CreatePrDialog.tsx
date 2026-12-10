// "Push and create pull request": pushes the worktree's branch (`git push -u origin <branch>`)
// and opens a pull request on its Gitea host, only after the user confirmed here. The backend
// flow (`create_pull_request` in src-tauri/src/integrations/pulls.rs) is reusable.
import { useEffect, useRef, useState } from "react";
import { api, errorText, type PrPrepare } from "./api";
import { refreshForge } from "./integrations";
import { prefillPr } from "./lib/pullRequest";
import { findWorktree, showInfo, useStore } from "./store";
import { t } from "./i18n";

export function CreatePrDialog({ path }: { path: string }) {
  const wt = useStore((s) => findWorktree(path, s)?.wt);
  const [prep, setPrep] = useState<PrPrepare | null>(null);
  const [base, setBase] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [bases, setBases] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Title and description follow the base until the user edits them.
  const edited = useRef(false);

  const close = () => useStore.setState({ showCreatePr: null });

  const load = (want: string | null) =>
    api
      .giteaPrPrepare(path, want)
      .then((p) => {
        setPrep(p);
        if (want === null) setBase(p.base);
        if (!edited.current) {
          const v = prefillPr(p.branch, p.subjects);
          setTitle(v.title);
          setBody(v.body);
        }
        setError(null);
      })
      .catch((e) => setError(errorText(e)));

  useEffect(() => {
    void load(null);
    api
      .listBranches(path)
      .then((list) => setBases([...new Set(list.filter((b) => b.remote).map((b) => b.localName))]))
      .catch(() => {});
  }, [path]);

  if (!wt) return null;

  const changeBase = (b: string) => {
    setBase(b);
    if (b.trim() && b.trim() !== prep?.base) void load(b.trim());
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prep) return;
    setBusy(true);
    setError(null);
    try {
      const pr = await api.createPullRequest(path, base.trim(), title, body, draft);
      showInfo(t("pr.created", { number: pr.number }));
      close();
      void refreshForge(path);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && close()}>
      <form className="modal pr-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}>
        <h2>{t("pr.title")}</h2>
        {prep ? (
          <p className="pr-intro">{t("pr.intro", { branch: prep.branch, repo: prep.repo, host: prep.host })}</p>
        ) : (
          !error && <p className="empty-hint">{t("common.loading")}</p>
        )}
        <label>
          {t("pr.base")}
          <input
            list="pr-bases"
            value={base}
            onChange={(e) => setBase(e.target.value)}
            onBlur={(e) => changeBase(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), changeBase(e.currentTarget.value))}
          />
          <datalist id="pr-bases">
            {bases.map((b) => (
              <option key={b} value={b}>
                {b === prep?.defaultBase ? t("pr.defaultBase") : undefined}
              </option>
            ))}
          </datalist>
        </label>
        <label>
          {t("pr.prTitle")}
          <input autoFocus value={title} onChange={(e) => ((edited.current = true), setTitle(e.target.value))} />
        </label>
        <label>
          {t("pr.body")}
          <textarea rows={6} value={body} onChange={(e) => ((edited.current = true), setBody(e.target.value))} />
        </label>
        {prep && (
          <p className="row-meta">
            {prep.subjects.length
              ? t("pr.commits", { count: prep.subjects.length, base: prep.base })
              : t("pr.noCommits", { base: prep.base })}
          </p>
        )}
        <label className="check">
          <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
          {t("pr.draft")}
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={close} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy || !prep || !title.trim() || !base.trim()}>
            {busy ? t("pr.creating") : t("pr.create")}
          </button>
        </div>
      </form>
    </div>
  );
}
