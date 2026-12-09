// Saved commands of a project: name + shell command, run from the command palette.
import { useState } from "react";
import type { SavedCommand } from "./api";
import { setProjectCommands, useStore } from "./store";
import { t } from "./i18n";

export function CommandsDialog({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects.find((p) => p.id === projectId));
  const [rows, setRows] = useState<SavedCommand[]>(() =>
    project?.commands?.length ? project.commands.map((c) => ({ ...c })) : [{ name: "", command: "" }],
  );
  const [busy, setBusy] = useState(false);

  const close = () => useStore.setState({ showCommands: null });
  if (!project) return null;

  const edit = (i: number, patch: Partial<SavedCommand>) =>
    setRows((rs) => rs.map((r, n) => (n === i ? { ...r, ...patch } : r)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    await setProjectCommands(projectId, rows);
    setBusy(false);
    close();
  }

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <form
        className="modal commands-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), close())}
      >
        <h2>{t("commands.title", { project: project.name })}</h2>
        <p className="commands-hint">{t("commands.hint")}</p>
        {rows.map((r, i) => (
          <div key={i} className="commands-row">
            <input
              autoFocus={i === rows.length - 1}
              placeholder={t("commands.name")}
              aria-label={t("commands.name")}
              value={r.name}
              onChange={(e) => edit(i, { name: e.target.value })}
            />
            <input
              className="commands-cmd"
              placeholder={t("commands.command")}
              aria-label={t("commands.command")}
              value={r.command}
              onChange={(e) => edit(i, { command: e.target.value })}
              spellCheck={false}
            />
            <button
              type="button"
              className="icon-btn"
              title={t("common.remove")}
              onClick={() => setRows((rs) => rs.filter((_, n) => n !== i))}
            >
              ×
            </button>
          </div>
        ))}
        <div>
          <button type="button" onClick={() => setRows((rs) => [...rs, { name: "", command: "" }])}>
            {t("commands.add")}
          </button>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={close}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {t("commands.save")}
          </button>
        </div>
      </form>
    </div>
  );
}
