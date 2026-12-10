// Applies project settings re-read from `.shellharbor/project.json` (e.g. after a checkout or
// an edit outside ShellHarbor) to the loaded projects, keeping their order and everything else.

import type { Project } from "../api";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** `null` if nothing changed; otherwise the updated list and the ids whose review scope changed. */
export function applySettings(
  current: Project[],
  fresh: Project[],
): { projects: Project[]; reviewChanged: string[] } | null {
  const byId = new Map(fresh.map((p) => [p.id, p]));
  const reviewChanged: string[] = [];
  let changed = false;
  const projects = current.map((p) => {
    const f = byId.get(p.id);
    if (!f) return p;
    const reviewDiffers = !same(p.review, f.review);
    if (!reviewDiffers && same(p.commands, f.commands) && p.settingsWarning === f.settingsWarning) return p;
    changed = true;
    if (reviewDiffers) reviewChanged.push(p.id);
    return { ...p, review: f.review, commands: f.commands, settingsWarning: f.settingsWarning };
  });
  return changed ? { projects, reviewChanged } : null;
}
