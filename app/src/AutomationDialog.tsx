// "Ticket automation" of a project: the recipe in `.shellharbor/project.json` (checked in: no
// tokens, paths or names) and, folded below it, the app-wide default prompt and question headings.
import { ask } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { errorText } from "./api";
import { automationApi, recipeChanged, useAutomation } from "./automation";
import { useJira } from "./jira";
import { fromForm, toForm, type AppSettings, type RecipeForm, type SettingsView } from "./lib/automation";
import { useStore } from "./store";
import { t } from "./i18n";
import "./jira.css";

const close = () => useAutomation.setState({ dialog: null });

export function AutomationHost() {
  const project = useAutomation((s) => s.dialog);
  return project ? <AutomationDialog projectPath={project} /> : null;
}

const PLACEHOLDERS = "{key} {summary} {url} {ticketFile} {questionsFile} {branch} {answerDeveloper} {answerRequester}";

function AutomationDialog({ projectPath }: { projectPath: string }) {
  const project = useStore((s) => s.projects.find((p) => p.path === projectPath));
  const sites = useJira((s) => s.sites);
  const [form, setForm] = useState<RecipeForm | null>(null);
  const [configured, setConfigured] = useState(false);
  const [defaultJql, setDefaultJql] = useState("");
  const [app, setApp] = useState<SettingsView | null>(null);
  const [appForm, setAppForm] = useState<AppSettings | null>(null);
  const [showApp, setShowApp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    automationApi
      .recipe(projectPath)
      .then((v) => {
        setForm(toForm(v.recipe));
        setConfigured(v.configured);
        setDefaultJql(v.recipe.jql ? "" : v.jql);
        if (v.error) setError(v.error);
      })
      .catch((e) => setError(errorText(e)));
    automationApi
      .settings()
      .then((v) => (setApp(v), setAppForm(v.settings)))
      .catch((e) => setError(errorText(e)));
  }, [projectPath]);

  if (!project) return null;

  const set = <K extends keyof RecipeForm>(k: K, v: RecipeForm[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const setTr = (k: "start" | "question" | "review", v: string) =>
    setForm((f) => (f ? { ...f, transitions: { ...f.transitions, [k]: v } } : f));
  const setLabel = (k: "developer" | "requester", v: string) =>
    setForm((f) => (f ? { ...f, answerLabels: { ...f.answerLabels, [k]: v } } : f));
  const setAppLabel = (k: "developer" | "requester", v: string) =>
    setAppForm((f) => (f ? { ...f, answerLabels: { ...f.answerLabels, [k]: v } } : f));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form || !appForm) return;
    setBusy(true);
    setError(null);
    try {
      if (JSON.stringify(appForm) !== JSON.stringify(app?.settings)) await automationApi.saveSettings(appForm);
      await automationApi.saveRecipe(projectPath, fromForm(form));
      void recipeChanged(projectPath);
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const ok = await ask(t("auto.removeConfirm", { project: project!.name }), {
      title: t("auto.title"),
      kind: "warning",
      okLabel: t("common.remove"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    try {
      await automationApi.saveRecipe(projectPath, null);
      void recipeChanged(projectPath);
      close();
    } catch (err) {
      setError(errorText(err));
    }
  }

  const appLabels = app?.builtinLabels;
  const labelPh = (k: "developer" | "requester") => appForm?.answerLabels[k] || appLabels?.[k] || "";

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && close()}>
      <form
        className="modal automation-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => void save(e)}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), close())}
      >
        <h2>{t("auto.dialogTitle", { project: project.name })}</h2>
        <p className="commands-hint">{t("auto.intro")}</p>
        {!form ? (
          !error && <p className="empty-hint">{t("common.loading")}</p>
        ) : (
          <div className="automation-fields">
            <label className="check">
              <input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
              {t("auto.enabled")}
            </label>

            <h3 className="integrations-head">{t("auto.find")}</h3>
            {!sites.some((s) => s.tokenSet) && <p className="form-error">{t("auto.noSite")}</p>}
            <div className="automation-grid">
              <label>
                {t("auto.site")}
                <select value={form.site} onChange={(e) => set("site", e.target.value)}>
                  <option value="">{t("auto.siteFirst")}</option>
                  {sites.map((s) => (
                    <option key={s.site} value={s.site}>
                      {s.site}
                    </option>
                  ))}
                  {form.site && !sites.some((s) => s.site === form.site) && (
                    <option value={form.site}>{form.site}</option>
                  )}
                </select>
              </label>
              <label>
                {t("auto.label")}
                <input value={form.label} onChange={(e) => set("label", e.target.value)} spellCheck={false} />
              </label>
            </div>
            <label>
              {t("auto.jql")}
              <input
                value={form.jql}
                placeholder={defaultJql || `labels = "${form.label || "readyforai"}" AND statusCategory != Done`}
                onChange={(e) => set("jql", e.target.value)}
                spellCheck={false}
              />
            </label>
            <div className="automation-grid">
              <label>
                {t("auto.labelSetBy")}
                <select
                  value={form.labelSetBy}
                  onChange={(e) => set("labelSetBy", e.target.value as RecipeForm["labelSetBy"])}
                >
                  <option value="self">{t("auto.labelSetBy.self")}</option>
                  <option value="accounts">{t("auto.labelSetBy.accounts")}</option>
                  <option value="anyone">{t("auto.labelSetBy.anyone")}</option>
                </select>
              </label>
              {form.labelSetBy === "accounts" && (
                <label>
                  {t("auto.labelAccounts")}
                  <input
                    value={form.labelAccounts}
                    onChange={(e) => set("labelAccounts", e.target.value)}
                    spellCheck={false}
                  />
                </label>
              )}
            </div>
            {form.labelSetBy === "anyone" && <p className="commands-hint">{t("auto.anyoneHint")}</p>}

            <h3 className="integrations-head">{t("auto.run")}</h3>
            <div className="automation-grid">
              <label>
                {t("auto.startMode")}
                <select
                  value={form.startMode}
                  onChange={(e) => set("startMode", e.target.value as RecipeForm["startMode"])}
                >
                  <option value="click">{t("auto.startMode.click")}</option>
                  <option value="automatic">{t("auto.startMode.automatic")}</option>
                </select>
              </label>
              <label>
                {t("auto.agent")}
                <select value={form.agent} onChange={(e) => set("agent", e.target.value as RecipeForm["agent"])}>
                  <option value="claude">Claude Code</option>
                  <option value="codex">Codex CLI</option>
                </select>
              </label>
              <label>
                {t("auto.maxParallel")}
                <input
                  inputMode="numeric"
                  value={form.maxParallel}
                  onChange={(e) => set("maxParallel", e.target.value)}
                />
              </label>
              <label>
                {t("auto.timeLimit")}
                <input
                  inputMode="numeric"
                  value={form.timeLimitMinutes}
                  onChange={(e) => set("timeLimitMinutes", e.target.value)}
                />
              </label>
            </div>
            <label>
              {t("auto.branch")}
              <input value={form.branch} onChange={(e) => set("branch", e.target.value)} spellCheck={false} />
            </label>
            <label>
              {t("auto.worktreeCommand")}
              <input
                className="mono"
                value={form.worktreeCommand}
                placeholder={t("auto.worktreeCommandPlaceholder")}
                onChange={(e) => set("worktreeCommand", e.target.value)}
                spellCheck={false}
              />
            </label>
            <label>
              {t("auto.prompt")}
              <textarea
                rows={5}
                value={form.prompt}
                placeholder={appForm?.defaultPrompt || app?.builtinPrompt}
                onChange={(e) => set("prompt", e.target.value)}
                spellCheck={false}
              />
            </label>
            <p className="commands-hint">{t("auto.placeholders", { list: PLACEHOLDERS })}</p>

            <h3 className="integrations-head">{t("auto.questions")}</h3>
            <label>
              {t("auto.questionsFile")}
              <input
                value={form.questionsFile}
                onChange={(e) => set("questionsFile", e.target.value)}
                spellCheck={false}
              />
            </label>
            <div className="automation-grid">
              <label>
                {t("auto.labelDeveloper")}
                <input
                  value={form.answerLabels.developer}
                  placeholder={labelPh("developer")}
                  onChange={(e) => setLabel("developer", e.target.value)}
                />
              </label>
              <label>
                {t("auto.labelRequester")}
                <input
                  value={form.answerLabels.requester}
                  placeholder={labelPh("requester")}
                  onChange={(e) => setLabel("requester", e.target.value)}
                />
              </label>
            </div>
            <p className="commands-hint">{t("auto.questionRoute")}</p>

            <h3 className="integrations-head">{t("auto.transitions")}</h3>
            <div className="automation-grid three">
              <label>
                {t("auto.trStart")}
                <input value={form.transitions.start} onChange={(e) => setTr("start", e.target.value)} />
              </label>
              <label>
                {t("auto.trQuestion")}
                <input value={form.transitions.question} onChange={(e) => setTr("question", e.target.value)} />
              </label>
              <label>
                {t("auto.trReview")}
                <input value={form.transitions.review} onChange={(e) => setTr("review", e.target.value)} />
              </label>
            </div>
            <p className="commands-hint">{t("auto.transitionsHint")}</p>
            <label>
              {t("auto.endAction")}
              <select
                value={form.endAction}
                onChange={(e) => set("endAction", e.target.value as RecipeForm["endAction"])}
              >
                <option value="offerPr">{t("auto.endAction.offerPr")}</option>
                <option value="nothing">{t("auto.endAction.nothing")}</option>
              </select>
            </label>

            <button type="button" className="link-btn automation-toggle" onClick={() => setShowApp((v) => !v)}>
              {showApp ? "▾" : "▸"} {t("auto.appDefaults")}
            </button>
            {showApp && appForm && (
              <>
                <p className="commands-hint">{t("auto.appDefaultsHint")}</p>
                <label>
                  {t("auto.defaultPrompt")}
                  <textarea
                    rows={6}
                    value={appForm.defaultPrompt}
                    placeholder={app?.builtinPrompt}
                    onChange={(e) => setAppForm({ ...appForm, defaultPrompt: e.target.value })}
                    spellCheck={false}
                  />
                </label>
                <div className="automation-grid">
                  <label>
                    {t("auto.labelDeveloper")}
                    <input
                      value={appForm.answerLabels.developer}
                      placeholder={appLabels?.developer}
                      onChange={(e) => setAppLabel("developer", e.target.value)}
                    />
                  </label>
                  <label>
                    {t("auto.labelRequester")}
                    <input
                      value={appForm.answerLabels.requester}
                      placeholder={appLabels?.requester}
                      onChange={(e) => setAppLabel("requester", e.target.value)}
                    />
                  </label>
                </div>
              </>
            )}
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          {configured && (
            <button type="button" onClick={() => void remove()} disabled={busy}>
              {t("auto.remove")}
            </button>
          )}
          <button type="button" onClick={close} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy || !form}>
            {t("auto.save")}
          </button>
        </div>
      </form>
    </div>
  );
}
