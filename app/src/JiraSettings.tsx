// Jira Cloud sites in the Integrations dialog: site, account e-mail and API token. The token goes
// straight to the backend (OS credential store); the page only learns "token stored: yes/no".
// Lives inside the dialog's form, so its own inputs keep Enter from submitting the Gitea part.
import { ask } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { errorText } from "./api";
import { jiraApi, reloadJira } from "./jira";
import type { JiraSite } from "./lib/jira";
import { t } from "./i18n";

type TestResult = { ok: boolean; text: string } | "testing";

export function JiraSettings() {
  const [sites, setSites] = useState<JiraSite[] | null>(null);
  const [site, setSite] = useState("");
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});

  const load = () =>
    jiraApi
      .sites()
      .then(setSites)
      .catch((e) => (setSites([]), setError(errorText(e))));

  useEffect(() => void load(), []);

  const test = async (s: string) => {
    setTests((m) => ({ ...m, [s]: "testing" }));
    try {
      const login = await jiraApi.test(s);
      setTests((m) => ({ ...m, [s]: { ok: true, text: t("integrations.connected", { login }) } }));
    } catch (e) {
      setTests((m) => ({ ...m, [s]: { ok: false, text: errorText(e) } }));
    }
  };

  const normalized = site.trim().replace(/\/+$/, "").toLowerCase();
  const known = sites?.find((x) => x.site === normalized || x.site === `https://${normalized}`);

  async function save() {
    if (!site.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await jiraApi.saveSite(site, email, token.trim() || null);
      setSite("");
      setEmail("");
      setToken("");
      await load();
      void reloadJira();
      if (s.tokenSet) await test(s.site);
      void reloadJira();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const remove = async (s: string) => {
    const ok = await ask(t("integrations.removeConfirm", { url: s }), {
      title: t("integrations.title"),
      kind: "warning",
      okLabel: t("common.remove"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    try {
      await jiraApi.removeSite(s);
      await load();
      void reloadJira();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const enter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") (e.preventDefault(), void save());
  };
  const canSave =
    !!site.trim() && (known ? !!token.trim() || (!!email.trim() && email.trim() !== known.email) : !!email.trim());

  return (
    <>
      <h3 className="integrations-head">{t("jira.section")}</h3>
      {!sites ? (
        <p className="empty-hint">{t("common.loading")}</p>
      ) : sites.length === 0 ? (
        <p className="commands-hint">{t("jira.none")}</p>
      ) : (
        <div className="integrations-list">
          {sites.map((s) => {
            const r = tests[s.site];
            return (
              <div key={s.site} className="integrations-host">
                <div className="integrations-row">
                  <button
                    type="button"
                    className="link-btn"
                    title={`${s.site}\n${s.email}`}
                    onClick={() => (setSite(s.site), setEmail(s.email))}
                  >
                    {s.site}
                  </button>
                  <span className={s.tokenSet ? "row-meta" : "row-meta integrations-missing"}>
                    {s.tokenSet ? t("integrations.tokenSet") : t("integrations.tokenMissing")}
                  </span>
                  <button type="button" disabled={!s.tokenSet || r === "testing"} onClick={() => void test(s.site)}>
                    {r === "testing" ? t("integrations.testing") : t("integrations.test")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("common.remove")}
                    onClick={() => void remove(s.site)}
                  >
                    ×
                  </button>
                </div>
                {r && r !== "testing" && <p className={r.ok ? "integrations-ok" : "form-error"}>{r.text}</p>}
              </div>
            );
          })}
        </div>
      )}
      <label>
        {t("jira.site")}
        <input
          value={site}
          placeholder={t("jira.sitePlaceholder")}
          onChange={(e) => setSite(e.target.value)}
          onKeyDown={enter}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
      </label>
      <label>
        {t("jira.email")}
        <input
          type="email"
          value={email}
          placeholder={t("jira.emailPlaceholder")}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={enter}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
      </label>
      <label>
        {known ? t("integrations.newToken") : t("jira.token")}
        <input
          type="password"
          value={token}
          placeholder={t("integrations.tokenPlaceholder")}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={enter}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="modal-actions">
        <button type="button" disabled={busy || !canSave} onClick={() => void save()}>
          {known ? t("jira.save") : t("jira.add")}
        </button>
      </div>
    </>
  );
}
