// Ticket automation in the sidebar: under an expanded project the tickets ready for the agent
// (with Start, or "starts automatically"), and on a worktree's secondary line the run's state
// (running / question / done). Data from `automation.ts`.
import type React from "react";
import { openMenu, type MenuItem } from "./ContextMenu";
import {
  confirmRecipeTrust,
  dismissRun,
  openAutomationDialog,
  projectAutomation,
  runOf,
  startByClick,
  useAutomation,
} from "./automation";
import { openForgePage } from "./integrations";
import { runMinutes, type Run } from "./lib/automation";
import { openFile } from "./files";
import { selectWorktree, useStore } from "./store";
import { t } from "./i18n";
import "./jira.css";

/** Opens a file of the run's worktree (questions, ticket) in the viewer. */
function openViewerFile(worktree: string, rel: string) {
  selectWorktree(worktree);
  openFile(worktree, `${worktree}/${rel}`);
}

/** Ready tickets of a project with an enabled recipe. */
export function AutomationReady({ projectPath }: { projectPath: string }) {
  const p = useAutomation((s) => projectAutomation(s, projectPath));
  const starting = useAutomation((s) => s.starting);
  if (!p || (!p.enabled && !p.recipeError)) return null;
  const problem = p.recipeError ?? p.pollError;
  const untrusted = p.enabled && !p.trusted && !p.recipeError;
  if (!p.ready.length && !problem && !untrusted && !starting.length) return null;
  const skipped = p.skipped.length
    ? "\n\n" + t("auto.skipped") + "\n" + p.skipped.map((x) => `${x.key}: ${x.reason}`).join("\n")
    : "";
  return (
    <div className="auto-ready">
      {problem && (
        <div className="auto-ready-row auto-problem" title={problem} onClick={() => openAutomationDialog(projectPath)}>
          ⚠ {t("auto.problem", { error: problem })}
        </div>
      )}
      {untrusted && (
        <div
          className="auto-ready-row auto-problem"
          title={t("auto.untrustedHint")}
          onClick={() => void confirmRecipeTrust(projectPath)}
        >
          ⚠ {t("auto.untrusted")}
        </div>
      )}
      {p.ready.map((x) => {
        const busy = starting.includes(x.key);
        const by = x.labeledBy ? `\n${t("auto.labeledBy", { name: x.labeledBy })}` : "";
        const held = x.held ? `\n${t(`auto.held.${x.held}`)}` : "";
        return (
          <div
            key={x.key}
            className="auto-ready-row"
            title={`${x.key}: ${x.summary}\n${x.status}${by}${held}${skipped}`}
          >
            <span className="auto-chip auto-ready-chip">{t("auto.state.ready")}</span>
            <button
              className="link-btn auto-key"
              onClick={(e) => (e.stopPropagation(), openForgePage(projectPath, x.url))}
            >
              {x.key}
            </button>
            <span className="auto-summary">{x.summary}</span>
            {p.startMode === "automatic" && p.trusted && !x.held && !busy ? (
              <span className="row-meta">{t("auto.autoStart")}</span>
            ) : (
              <button
                className="auto-start"
                disabled={busy}
                onClick={(e) => (e.stopPropagation(), void startByClick(p, x.key))}
              >
                {busy ? t("auto.starting") : t("auto.start")}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Whether the worktree has an automation run (its secondary line is shown for it). */
export function useHasRun(path: string): boolean {
  return useAutomation((s) => !!runOf(s, path));
}

function runTooltip(run: Run, offerPr: boolean, limit: number): string {
  const lines = [`${run.key}: ${run.summary}`, t(`auto.state.${run.state}.long`)];
  lines.push(t("auto.since", { count: runMinutes(run, Date.now() / 1000) }));
  if (limit) lines.push(t("auto.limit", { count: limit }));
  if (run.state === "question") lines.push(t("auto.questionsAt", { path: run.questionsFile }));
  if (run.state === "done") lines.push(t("auto.ahead", { count: run.ahead }));
  if (run.warning) lines.push("", run.warning);
  lines.push("", run.state === "done" && offerPr ? t("auto.chipHintPr") : t("auto.chipHint"));
  return lines.join("\n");
}

export function AutomationChip({ path }: { path: string }) {
  const run = useAutomation((s) => runOf(s, path));
  const p = useAutomation((s) => (run ? projectAutomation(s, run.project) : undefined));
  if (!run) return null;
  const offerPr = (p?.endAction ?? "offerPr") === "offerPr";
  const openPr = () => useStore.setState({ showCreatePr: path });
  const onClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (run.state === "done" && offerPr) openPr();
    else if (run.state === "question") openViewerFile(path, run.questionsFile);
    else openForgePage(path, run.url);
  };
  const onMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [];
    if (run.state === "done" && offerPr) items.push({ label: t("pr.menu"), run: openPr });
    items.push({ label: t("auto.openQuestions"), run: () => openViewerFile(path, run.questionsFile) });
    items.push({ label: t("auto.openTicketFile"), run: () => openViewerFile(path, run.ticketFile) });
    items.push({ label: t("jira.openIssue"), run: () => openForgePage(path, run.url) });
    items.push({ label: t("auto.recipe"), run: () => openAutomationDialog(run.project) });
    items.push({ label: t("auto.dismiss"), run: () => void dismissRun(run.key) });
    openMenu(e, items);
  };
  return (
    <button
      className={`auto-chip auto-${run.state}${run.warning ? " auto-warn" : ""}`}
      title={runTooltip(run, offerPr, p?.timeLimitMinutes ?? 0)}
      onClick={onClick}
      onContextMenu={onMenu}
    >
      {run.state === "done" && offerPr ? t("auto.state.donePr") : t(`auto.state.${run.state}`)}
    </button>
  );
}
