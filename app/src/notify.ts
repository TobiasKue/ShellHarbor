// Notifications and (macOS only) the Dock badge for sessions that need attention.
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "./api";
import { agentName, agentText } from "./lib/agent";
import { t } from "./i18n";
import { IS_MAC } from "./lib/keys";
import { openTarget, parseTarget, type NotifyTarget } from "./lib/notifyTarget";
import { activateSession, findWorktree, selectWorktree, sessionLabel, showInfo, useStore } from "./store";
import { focusTerminal } from "./terminals";
import { appFocused, isLeader, listenHere } from "./windows";

let allowed: boolean | null = null;
const lastSent = new Map<number, number>();

async function permitted() {
  if (allowed === null) {
    allowed = await isPermissionGranted().catch(() => false);
    if (!allowed) allowed = (await requestPermission().catch(() => "denied")) === "granted";
  }
  return allowed;
}

/** Clickable where the backend can (macOS app bundle), else through the plugin. */
async function send(title: string, body: string, target: NotifyTarget) {
  if (await api.notifyNative(title, body, target).catch(() => false)) return;
  if (await permitted()) sendNotification({ title, body });
}

/** A click on a notification: the backend brought this window to the front, show the target. */
export function listenNotificationClicks() {
  return listenHere<unknown>("notification-open", (e) => {
    const target = parseTarget(e.payload);
    if (!target) return;
    openTarget(target, {
      sessionExists: (id) => id in useStore.getState().sessions,
      activateSession,
      focusTerminal,
      selectWorktree,
    });
  });
}

/** A `shellharbor://open` link whose session is not in any terminal (src-tauri/src/deeplink.rs);
 * found sessions arrive as `notification-open`. */
export function listenUnknownLinks() {
  return listenHere("deep-link-unknown", () => showInfo(t("app.linkUnknown")));
}

export async function notifyAttention(id: number, reason: "bell" | "done" | "exit" | "waiting") {
  // One window speaks for the app; nothing while the user looks at any of its windows.
  if (appFocused() || !isLeader()) return;
  const now = Date.now();
  if (reason !== "waiting" && now - (lastSent.get(id) ?? 0) < 20000) return;
  lastSent.set(id, now);
  const s = useStore.getState();
  const x = s.sessions[id];
  if (!x) return;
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
  await send(`${sessionLabel(x, s)} ${what}`, where, { kind: "session", id });
}

/** A pull request or CI change of a worktree (integrations.ts) or an automation run; same rules
 * as above. A click opens `target`. */
export async function notifyForge(title: string, body: string, target: NotifyTarget) {
  if (appFocused() || !isLeader()) return;
  await send(title, body, target);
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
