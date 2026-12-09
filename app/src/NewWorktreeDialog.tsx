import { useEffect, useState } from "react";
import { api, type Branch, type WorktreeDefaults } from "./api";
import { newSession, refreshWorktrees, selectWorktree, showError, useStore } from "./store";
import { t } from "./i18n";

export function NewWorktreeDialog({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId));
  const [branches, setBranches] = useState<Branch[]>([]);
  const [newBranch, setNewBranch] = useState(true);
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState("");
  const [path, setPath] = useState("");
  const [pathEdited, setPathEdited] = useState(false);
  const [openTerminal, setOpenTerminal] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<WorktreeDefaults | null>(null);

  const close = () => useStore.setState({ showNewWorktree: null });

  useEffect(() => {
    if (!project) return;
    void Promise.all([api.listBranches(project.path), api.worktreeDefaults(project.path)]).then(([list, d]) => {
      setBranches(list);
      setDefaults(d);
      const main = useStore.getState().worktrees[project.id]?.[0]?.branch;
      setBase(d.base ?? main ?? list[0]?.name ?? "");
    });
  }, [project]);

  // Branch name git should check out: a remote branch becomes a local tracking branch.
  const target = newBranch ? branch.trim() : (branches.find((b) => b.name === branch)?.localName ?? branch);

  useEffect(() => {
    if (!project || pathEdited) return;
    // Until a branch is chosen, show the worktrees folder so the location is visible.
    if (!target) setPath(defaults ? defaults.folder + "/" : "");
    else void api.suggestWorktreePath(project.path, target).then(setPath);
  }, [project, target, pathEdited, defaults]);

  const used = new Set((useStore.getState().worktrees[projectId] ?? []).map((w) => w.branch));
  const local = new Set(branches.filter((b) => !b.remote).map((b) => b.name));
  // Existing branches that are not checked out yet; remote ones only without a local twin.
  const checkoutable = branches.filter((b) =>
    b.remote ? !local.has(b.localName) && !used.has(b.localName) : !used.has(b.name),
  );

  // "Existing branch": preselect the most recently used one that can be checked out.
  useEffect(() => {
    if (!newBranch && !branch && checkoutable.length) setBranch(checkoutable[0].name);
  }, [newBranch, branch, checkoutable]);

  if (!project) return null;
  const noCommits = defaults?.hasCommits === false;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!project || !branch.trim() || !path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.addWorktree(project.path, path.trim(), target, newBranch, newBranch ? base || null : null);
      await refreshWorktrees(project);
      const created = useStore.getState().worktrees[project.id]?.find((w) => w.branch === target);
      const wtPath = created?.path ?? path.trim();
      selectWorktree(wtPath);
      if (openTerminal) await newSession(wtPath, project.id);
      close();
    } catch (err) {
      setError(typeof err === "string" ? err : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <form
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => void submit(e).catch(showError)}
      >
        <h2>{t("newWorktree.title", { project: project.name })}</h2>

        <div className="segmented">
          <button
            type="button"
            className={newBranch ? "is-on" : ""}
            onClick={() => (setNewBranch(true), setBranch(""))}
          >
            {t("newWorktree.newBranch")}
          </button>
          <button
            type="button"
            className={!newBranch ? "is-on" : ""}
            onClick={() => (setNewBranch(false), setBranch(""))}
          >
            {t("newWorktree.existingBranch")}
          </button>
        </div>

        {newBranch ? (
          <>
            <label>
              {t("newWorktree.branchName")}
              <input
                autoFocus
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                placeholder={t("newWorktree.branchPlaceholder")}
              />
            </label>
            <label>
              {t("newWorktree.base")}
              <select value={base} onChange={(e) => setBase(e.target.value)}>
                {base && !branches.some((b) => b.name === base) && <option>{base}</option>}
                {branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                    {b.name === defaults?.base ? t("newWorktree.default") : ""}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <label>
            {t("newWorktree.branch")}
            <select autoFocus value={branch} onChange={(e) => setBranch(e.target.value)}>
              {checkoutable.length === 0 && <option value="">{t("newWorktree.noFreeBranch")}</option>}
              {checkoutable.map((b) => (
                <option key={b.name}>{b.name}</option>
              ))}
            </select>
          </label>
        )}

        <label>
          {t("newWorktree.folder")}
          <input
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setPathEdited(true);
            }}
          />
        </label>

        <label className="check">
          <input type="checkbox" checked={openTerminal} onChange={(e) => setOpenTerminal(e.target.checked)} />
          {t("newWorktree.openTerminal")}
        </label>

        {noCommits && <p className="form-error">{t("newWorktree.noCommits")}</p>}
        {error && <p className="form-error">{error}</p>}

        <div className="modal-actions">
          <button type="button" onClick={close}>
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || noCommits || !branch.trim() || !path.trim() || path.trim().endsWith("/")}
          >
            {busy ? t("newWorktree.creating") : t("newWorktree.create")}
          </button>
        </div>
      </form>
    </div>
  );
}
