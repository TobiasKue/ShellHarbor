// Notifications and (macOS only) the Dock badge for sessions that need attention.
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { agentName, agentText } from "./lib/agent";
import { t } from "./i18n";
import { IS_MAC } from "./lib/keys";
import { findWorktree, sessionLabel, useStore } from "./store";
import { appFocused, isLeader } from "./windows";

let allowed: boolean | null = null;
const lastSent = new Map<number, number>();

async function permitted() {
  if (allowed === null) {
    allowed = await isPermissionGranted().catch(() => false);
    if (!allowed) allowed = (await requestPermission().catch(() => "denied")) === "granted";
  }
  return allowed;
}

export async function notifyAttention(id: number, reason: "bell" | "done" | "exit" | "waiting") {
  // One window speaks for the app; nothing while the user looks at any of its windows.
  if (appFocused() || !isLeader()) return;
  const now = Date.now();
  if (reason !== "waiting" && now - (lastSent.get(id) ?? 0) < 20000) return;
  lastSent.set(id, now);
  const s = useStore.getState();
  const x = s.sessions[id];
  if (!x || !(await permitted())) return;
  const wt = findWorktree(x.meta?.worktreePath ?? null);
  const where = wt ? `${wt.project.name} / ${wt.wt.branch ?? t("common.folder")}` : x.cwd;
  const c = s.agents[id];
  const what =
    reason === "exit"
      ? t("notify.exited")
      : reason === "bell"
        ? t("notify.bell")
        : reason === "waiting"
          ? c
            ? `${agentName(c)}: ${agentText(c)}`
            : t("agent.waiting")
          : t("notify.done");
  sendNotification({ title: `${sessionLabel(x, s)} ${what}`, body: where });
}

/** A pull request or CI change of a worktree (integrations.ts); same rules as above. */
export async function notifyForge(title: string, body: string) {
  if (appFocused() || !isLeader() || !(await permitted())) return;
  sendNotification({ title, body });
}

/** Keeps the Dock badge at the number of sessions waiting for attention (macOS only). */
export function trackBadge() {
  if (!IS_MAC) return () => {};
  let last = -1;
  return useStore.subscribe((s) => {
    const n = Object.values(s.bell).filter(Boolean).length;
    if (n === last || !isLeader()) return;
    last = n;
    void getCurrentWindow()
      .setBadgeCount(n > 0 ? n : undefined)
      .catch(() => {});
  });
}
