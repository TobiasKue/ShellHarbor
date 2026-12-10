// "Integrations": Gitea hosts and their access tokens. The token goes straight to the backend,
// which keeps it in the OS credential store; the page only ever learns "token stored: yes/no".
import { ask } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { api, errorText, type GiteaHost } from "./api";
import { reloadIntegrations } from "./integrations";
import { JiraSettings } from "./JiraSettings";
import { useStore } from "./store";
import { t } from "./i18n";

type TestResult = { ok: boolean; text: string } | "testing";

export function IntegrationsDialog() {
  const [hosts, setHosts] = useState<GiteaHost[] | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});

  const close = () => useStore.setState({ showIntegrations: false });

  const load = () =>
    api
      .integrationsList()
      .then((v) => setHosts(v.gitea))
      .catch((e) => (setHosts([]), setError(errorText(e))));

  useEffect(() => void load(), []);

  const test = async (host: string) => {
    setTests((m) => ({ ...m, [host]: "testing" }));
    try {
      const login = await api.giteaTest(host);
      setTests((m) => ({ ...m, [host]: { ok: true, text: t("integrations.connected", { login }) } }));
    } catch (e) {
      setTests((m) => ({ ...m, [host]: { ok: false, text: errorText(e) } }));
    }
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const h = await api.giteaSaveHost(url, token.trim() || null);
      setUrl("");
      setToken("");
      await load();
      void reloadIntegrations();
      if (h.tokenSet) void test(h.url);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const remove = async (host: string) => {
    const ok = await ask(t("integrations.removeConfirm", { url: host }), {
      title: t("integrations.title"),
      kind: "warning",
      okLabel: t("common.remove"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    try {
      await api.giteaRemoveHost(host);
      await load();
      void reloadIntegrations();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const known = hosts?.some((h) => h.url === url.trim().replace(/\/+$/, ""));

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <form
        className="modal integrations-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), close())}
      >
        <h2>{t("integrations.title")}</h2>
        <p className="commands-hint">{t("integrations.intro")}</p>
        <JiraSettings />
        <h3 className="integrations-head">{t("integrations.gitea")}</h3>
        {!hosts ? (
          <p className="empty-hint">{t("common.loading")}</p>
        ) : hosts.length === 0 ? (
          <p className="commands-hint">{t("integrations.none")}</p>
        ) : (
          <div className="integrations-list">
            {hosts.map((h) => {
              const r = tests[h.url];
              return (
                <div key={h.url} className="integrations-host">
                  <div className="integrations-row">
                    <button type="button" className="link-btn" title={h.url} onClick={() => setUrl(h.url)}>
                      {h.url}
                    </button>
                    <span className={h.tokenSet ? "row-meta" : "row-meta integrations-missing"}>
                      {h.tokenSet ? t("integrations.tokenSet") : t("integrations.tokenMissing")}
                    </span>
                    <button type="button" disabled={!h.tokenSet || r === "testing"} onClick={() => void test(h.url)}>
                      {r === "testing" ? t("integrations.testing") : t("integrations.test")}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("common.remove")}
                      onClick={() => void remove(h.url)}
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
          {t("integrations.url")}
          <input
            autoFocus
            value={url}
            placeholder={t("integrations.urlPlaceholder")}
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
        <label>
          {known ? t("integrations.newToken") : t("integrations.token")}
          <input
            type="password"
            value={token}
            placeholder={t("integrations.tokenPlaceholder")}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={close}>
            {t("common.close")}
          </button>
          <button type="submit" className="primary" disabled={busy || !url.trim() || (known && !token.trim())}>
            {known ? t("integrations.save") : t("integrations.add")}
          </button>
        </div>
      </form>
    </div>
  );
}
