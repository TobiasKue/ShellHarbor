// "Trust this?" for settings from the repository: every value in full, line breaks visible.
import { useTrustPrompt } from "./trustPrompt";
import { t } from "./i18n";

export function TrustDialog() {
  const q = useTrustPrompt((s) => s.question);
  if (!q) return null;
  const cancel = () => q.answer(false);
  return (
    <div className="modal-backdrop" onMouseDown={cancel}>
      <div
        className="modal trust-dialog"
        role="alertdialog"
        aria-label={q.title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && cancel()}
      >
        <h2>{q.title}</h2>
        <p>{q.intro}</p>
        <dl className="trust-rows">
          {q.rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <pre>{value || t("trust.empty")}</pre>
              </dd>
            </div>
          ))}
        </dl>
        <div className="modal-actions">
          {/* Cancel first and focused: Enter does not trust by accident. */}
          <button type="button" autoFocus onClick={cancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="primary" onClick={() => q.answer(true)}>
            {t("trust.trust")}
          </button>
        </div>
      </div>
    </div>
  );
}
