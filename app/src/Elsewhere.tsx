// Stands in for a terminal or browser tab that another window shows (see windows.ts).

import { t } from "./i18n";
import { takeTab } from "./windows";

export function Elsewhere({ tabKey }: { tabKey: string }) {
  return (
    <div className="workspace-empty elsewhere">
      <span>{t("app.otherWindow")}</span>
      <button onClick={() => takeTab(tabKey)}>{t("app.showHere")}</button>
    </div>
  );
}
