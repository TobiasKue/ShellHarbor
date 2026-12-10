// "Clean up merged worktrees": clean linked worktrees whose branch is merged into the default
// branch (found by `src-tauri/src/cleanup.rs`) or whose pull request on Gitea is merged
// (`integrations/pulls.rs`, catches squash merges), removed without force; branches with `-d`,
// those merged through a pull request with `-D` only while they still point to the checked commit.
import { useEffect, useState } from "react";
import { api, errorText, type Cleanup } from "./api";
import { closeSession, refreshWorktrees, selectWorktree, sessionsOf, showError, useStore } from "./store";
import { t } from "./i18n";

export function CleanupDialog({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId));
  const [data, setData] = useState<Cleanup | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  const close = () => useStore.setState({ showCleanup: null });

  useEffect(() => {
    if (!project) return;
    api
      .mergedWorktrees(project.path)
      .then((d) => {
        setData(d);
        setChosen(new Set(d.candidates.map((c) => c.path)));
      })
      .catch((e) => {
        showError(e);
        useStore.setState({ showCleanup: null });
      });
  }, [project]);

  if (!project) return null;

  const toggle = (path: string, on: boolean) =>
    setChosen((cur) => {
      const next = new Set(cur);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });

  const run = async () => {
    if (!data) return;
    setBusy(true);
    const failed: string[] = [];
    for (const c of data.candidates.filter((c) => chosen.has(c.path))) {
      try {
        for (const x of sessionsOf(c.path)) await closeSession(x.id);
        // Without force: git refuses if changes appeared in the meantime.
        await api.removeWorktree(project.path, c.path, false);
        if (deleteBranch) await api.deleteBranch(project.path, c.branch, c.pull ? c.tip : null);
      } catch (e) {
        failed.push(t("cleanup.failed", { name: c.branch, error: errorText(e) }));
      }
    }
    await refreshWorktrees(project);
    const sel = useStore.getState().selectedWorktree;
    if (sel && data.candidates.some((c) => c.path === sel && chosen.has(c.path))) selectWorktree(project.path);
    setBusy(false);
    if (failed.length) setErrors(failed);
    else close();
  };

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>
          {t("cleanup.title")} <span className="row-meta">{project.name}</span>
        </h2>
        {!data ? (
          <p className="empty-hint">{t("common.loading")}</p>
        ) : !data.base ? (
          <p>{t("cleanup.noBase")}</p>
        ) : data.candidates.length === 0 ? (
          <p>{t("cleanup.none", { base: data.base })}</p>
        ) : (
          <>
            <p>{t("cleanup.intro", { base: data.base })}</p>
            <div className="cleanup-list">
              {data.candidates.map((c) => (
                <label key={c.path} className="check" title={c.path}>
                  <input
                    type="checkbox"
                    checked={chosen.has(c.path)}
                    onChange={(e) => toggle(c.path, e.target.checked)}
                  />
                  {c.branch}
                  {c.pull && (
                    <span className="cleanup-pr" title={c.pull.url}>
                      {t("cleanup.viaPr", { number: c.pull.number })}
                    </span>
                  )}{" "}
                  <span className="row-meta">{c.path}</span>
                </label>
              ))}
            </div>
            <label className="check">
              <input type="checkbox" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
              {t("cleanup.deleteBranch")}
            </label>
          </>
        )}
        {data?.forgeError && <p className="cleanup-hint">{t("cleanup.forgeError", { error: data.forgeError })}</p>}
        <p className="cleanup-hint">{t("cleanup.hint")}</p>
        {errors.map((e) => (
          <p key={e} className="form-error">
            {e}
          </p>
        ))}
        <div className="modal-actions">
          <button type="button" onClick={close}>
            {errors.length ? t("common.close") : t("common.cancel")}
          </button>
          {!!data?.candidates.length && !errors.length && (
            <button className="primary" disabled={busy || chosen.size === 0} onClick={() => void run()}>
              {t("cleanup.remove", { count: chosen.size })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
