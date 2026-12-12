// Banner after an agent finished: "… is done: 3 files changed since 14:32. [Show changes]".
import { sinceTime } from "./files";
import { pickSnapshot } from "./lib/since";
import { showSessionChanges, useChangesOffer } from "./sessionChanges";
import { sessionLabel, useStore } from "./store";
import { t } from "./i18n";

export function ChangesOffer() {
  const offer = useChangesOffer((s) => s.offer);
  const x = useStore((s) => (offer ? s.sessions[offer.id] : undefined));
  const name = useStore((s) => (x ? sessionLabel(x, s) : ""));
  const snap = pickSnapshot(x?.meta)?.snap;
  if (!offer || !x || !snap) return null;
  const dismiss = () => useChangesOffer.setState({ offer: null });
  // The whole strip shows the changes; only the button on the right closes it.
  return (
    <div
      className="banner banner-info banner-bottom banner-action"
      role="button"
      title={t("since.offerShow")}
      onClick={() => void showSessionChanges(offer.id)}
    >
      <span className="banner-text">{t("since.offer", { name, count: offer.count, time: sinceTime(snap.at) })}</span>
      <button onClick={(e) => (e.stopPropagation(), dismiss())}>{t("common.close")}</button>
    </div>
  );
}
