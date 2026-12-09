import { openUrl as open } from "@tauri-apps/plugin-opener";

export function openUrl(uri: string) {
  void open(uri).catch(() => {});
}
