// Release builds on Windows are GUI programs: no console window next to the app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod claude;
mod cleanup;
mod daemon;
mod deeplink;
mod dropped;
mod files;
mod git;
mod integrations;
mod migration;
mod notifications;
mod ports;
mod projects;
mod repo_settings;
mod reviews;
mod snapshot;
mod subagents;
mod trust;
mod windows;

use daemon::{DaemonClient, OutputChannel};
use harbor_protocol::{Event, Request, SessionId, SessionInfo};
use projects::{Project, ProjectStore, ReviewScope, SavedCommand};
use reviews::{ReviewState, ReviewStore};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Manager, State};
use trust::TrustStore;

type R<T> = Result<T, String>;

fn expect_session(ev: Event) -> R<SessionInfo> {
    match ev {
        Event::Session { session } => Ok(session),
        other => Err(format!("Unexpected response: {other:?}")),
    }
}

#[tauri::command]
async fn list_sessions(w: tauri::Window, d: State<'_, DaemonClient>) -> R<Vec<SessionInfo>> {
    match d.call(w.label(), Request::List).await? {
        Event::Sessions { sessions } => Ok(sessions),
        other => Err(format!("Unexpected response: {other:?}")),
    }
}

#[tauri::command]
async fn create_session(
    w: tauri::Window,
    d: State<'_, DaemonClient>,
    cwd: String,
    cols: u16,
    rows: u16,
    meta: serde_json::Value,
) -> R<SessionInfo> {
    expect_session(
        d.call(
            w.label(),
            Request::Create {
                cwd,
                cols,
                rows,
                command: None,
                env: vec![],
                meta,
            },
        )
        .await?,
    )
}

#[tauri::command]
async fn attach_session(w: tauri::Window, d: State<'_, DaemonClient>, id: SessionId, on_data: OutputChannel) -> R<()> {
    d.attach(w.label(), id, on_data).await
}

#[tauri::command]
async fn detach_session(w: tauri::Window, d: State<'_, DaemonClient>, id: SessionId) -> R<()> {
    d.detach(w.label(), id).await
}

#[tauri::command]
async fn write_session(
    w: tauri::Window,
    d: State<'_, DaemonClient>,
    id: SessionId,
    data: String,
    binary: bool,
) -> R<()> {
    // xterm delivers binary input as a string of code points 0..=255.
    let bytes: Vec<u8> = if binary {
        data.chars().map(|c| c as u32 as u8).collect()
    } else {
        data.into_bytes()
    };
    d.write(w.label(), id, &bytes).await
}

#[tauri::command]
async fn resize_session(w: tauri::Window, d: State<'_, DaemonClient>, id: SessionId, cols: u16, rows: u16) -> R<()> {
    d.call(w.label(), Request::Resize { id, cols, rows }).await.map(|_| ())
}

#[tauri::command]
async fn kill_session(w: tauri::Window, d: State<'_, DaemonClient>, id: SessionId) -> R<()> {
    d.call(w.label(), Request::Kill { id }).await.map(|_| ())
}

#[tauri::command]
async fn set_session_meta(
    w: tauri::Window,
    d: State<'_, DaemonClient>,
    id: SessionId,
    meta: serde_json::Value,
) -> R<SessionInfo> {
    expect_session(d.call(w.label(), Request::SetMeta { id, meta }).await?)
}

/// Lets the asset protocol (file previews) read below an opened project or worktree folder.
fn allow_assets(app: &tauri::AppHandle, dir: &str) {
    let _ = app.asset_protocol_scope().allow_directory(dir, true);
}

#[tauri::command]
fn list_projects(app: tauri::AppHandle, p: State<'_, ProjectStore>) -> Vec<Project> {
    let list = p.list();
    list.iter().for_each(|x| allow_assets(&app, &x.path));
    list
}

#[tauri::command]
async fn add_project(app: tauri::AppHandle, p: State<'_, ProjectStore>, path: String) -> R<Project> {
    let root = tauri::async_runtime::spawn_blocking(move || git::main_worktree(&path))
        .await
        .map_err(|e| e.to_string())??;
    let project = p.add(root)?;
    allow_assets(&app, &project.path);
    Ok(project)
}

#[tauri::command]
fn remove_project(p: State<'_, ProjectStore>, id: String) -> R<()> {
    p.remove(&id)
}

#[tauri::command]
fn set_review_scope(p: State<'_, ProjectStore>, id: String, scope: ReviewScope) -> R<Project> {
    p.set_review_scope(&id, scope)
}

#[tauri::command]
async fn review_state(r: State<'_, ReviewStore>, worktree: String, rels: Vec<String>) -> R<Vec<ReviewState>> {
    // Reads the files to fingerprint them; keep it off the main thread.
    Ok(r.state(&worktree, &rels))
}

#[tauri::command]
async fn mark_reviewed(r: State<'_, ReviewStore>, worktree: String, rels: Vec<String>, reviewed: bool) -> R<()> {
    r.mark(&worktree, &rels, reviewed)
}

#[tauri::command]
fn reorder_projects(p: State<'_, ProjectStore>, ids: Vec<String>) -> R<()> {
    p.reorder(&ids)
}

#[tauri::command]
fn set_worktree_order(p: State<'_, ProjectStore>, id: String, paths: Vec<String>) -> R<Project> {
    p.set_worktree_order(&id, paths)
}

/// Saves the commands from the commands dialog. New or changed ones were written by the user
/// there and are trusted; unchanged ones keep their state.
#[tauri::command]
fn set_project_commands(
    p: State<'_, ProjectStore>,
    t: State<'_, Arc<TrustStore>>,
    id: String,
    commands: Vec<SavedCommand>,
) -> R<Project> {
    trust::save_commands(&p, &t, &id, commands)
}

/// Whether a saved command (it comes from `.shellharbor/project.json`) is trusted on this machine.
#[tauri::command]
fn command_trusted(
    p: State<'_, ProjectStore>,
    t: State<'_, Arc<TrustStore>>,
    id: String,
    command: SavedCommand,
) -> R<bool> {
    let path = trust::listed_command(&p, &id, &command)?;
    Ok(t.command_trusted(&path, &command))
}

/// Trusts a saved command the user was shown in full.
#[tauri::command]
fn trust_command(
    p: State<'_, ProjectStore>,
    t: State<'_, Arc<TrustStore>>,
    id: String,
    command: SavedCommand,
) -> R<()> {
    let path = trust::listed_command(&p, &id, &command)?;
    t.trust(&path, trust::Kind::Command, &trust::command_hash(&command))
}

/// Types a saved command into a terminal; refused unless it is trusted. The only way the web view
/// runs a saved command.
#[tauri::command]
async fn run_saved_command(
    w: tauri::Window,
    d: State<'_, DaemonClient>,
    p: State<'_, ProjectStore>,
    t: State<'_, Arc<TrustStore>>,
    id: String,
    session: SessionId,
    command: SavedCommand,
) -> R<()> {
    let path = trust::listed_command(&p, &id, &command)?;
    if !t.command_trusted(&path, &command) {
        return Err("This saved command is not trusted yet".into());
    }
    // CR is what the Enter key sends.
    d.write(w.label(), session, format!("{}\r", command.command).as_bytes())
        .await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_worktrees(app: tauri::AppHandle, path: String) -> R<Vec<git::Worktree>> {
    let list = blocking(move || git::worktrees(&path)).await?;
    list.iter().for_each(|w| allow_assets(&app, &w.path));
    Ok(list)
}

#[tauri::command]
async fn worktree_status(path: String) -> R<git::Status> {
    blocking(move || git::status(&path)).await
}

#[tauri::command]
async fn list_branches(path: String) -> R<Vec<git::Branch>> {
    blocking(move || git::branches(&path)).await
}

#[tauri::command]
async fn worktree_defaults(repo: String) -> git::WorktreeDefaults {
    tauri::async_runtime::spawn_blocking(move || git::worktree_defaults(&repo))
        .await
        .unwrap_or(git::WorktreeDefaults {
            base: None,
            has_commits: true,
            folder: String::new(),
        })
}

#[tauri::command]
fn suggest_worktree_path(repo: String, branch: String) -> String {
    git::suggest_path(&repo, &branch)
}

#[tauri::command]
async fn add_worktree(repo: String, path: String, branch: String, new_branch: bool, base: Option<String>) -> R<()> {
    blocking(move || git::add_worktree(&repo, &path, &branch, new_branch, base.as_deref())).await
}

#[tauri::command]
async fn remove_worktree(repo: String, path: String, force: bool) -> R<()> {
    blocking(move || git::remove_worktree(&repo, &path, force)).await
}

#[tauri::command]
async fn list_dir(path: String) -> R<Vec<files::Entry>> {
    blocking(move || files::list_dir(&path)).await
}

#[tauri::command]
async fn read_file(path: String) -> R<files::FileContent> {
    blocking(move || files::read_file(&path)).await
}

#[tauri::command]
async fn write_file(path: String, content: String) -> R<u64> {
    blocking(move || files::write_file(&path, &content)).await
}

#[tauri::command]
async fn file_mtime(path: String) -> R<Option<u64>> {
    blocking(move || Ok(files::stat_mtime(&path))).await
}

/// Lets the asset protocol read one file the user opened outside the projects, such as an image
/// in a temporary folder; `read_file` reads any path already, so this widens nothing.
#[tauri::command]
fn allow_preview_file(app: tauri::AppHandle, path: String) -> bool {
    std::path::Path::new(&path).is_file() && app.asset_protocol_scope().allow_file(&path).is_ok()
}

/// Lets the asset protocol read below the folder of an HTML or Markdown file the user opened
/// outside the projects, for its relative images; the page itself runs without scripts.
#[tauri::command]
fn allow_preview_folder(app: tauri::AppHandle, path: String) -> bool {
    let file = std::path::Path::new(&path);
    match file.parent() {
        Some(dir) if file.is_file() && dir.parent().is_some() => {
            app.asset_protocol_scope().allow_directory(dir, true).is_ok()
        }
        _ => false,
    }
}

#[tauri::command]
async fn is_pdf(path: String) -> R<bool> {
    blocking(move || Ok(files::is_pdf(&path))).await
}

/// For each port: does a local server accept connections on it (dev-server detection)?
#[tauri::command]
async fn ports_alive(ports: Vec<u16>) -> Vec<bool> {
    tauri::async_runtime::spawn_blocking(move || ports.into_iter().map(crate::ports::listening).collect())
        .await
        .unwrap_or_default()
}

/// Directory extensions that macOS treats as a bundle: `open` would launch or install them.
const BUNDLE_EXTENSIONS: &[&str] = &[
    "app",
    "appex",
    "bundle",
    "framework",
    "kext",
    "mpkg",
    "pkg",
    "plugin",
    "prefpane",
    "qlgenerator",
    "saver",
    "workflow",
    "xpc",
];

fn is_bundle(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| BUNDLE_EXTENSIONS.iter().any(|b| b.eq_ignore_ascii_case(e)))
}

/// Opens `path` in the file manager if it is a directory; false if it is not one. Bundles
/// (`Tool.app` from terminal output) are only revealed, never opened, so a click cannot start them.
#[tauri::command]
fn open_dir(app: tauri::AppHandle, path: String) -> R<bool> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::Path::new(&path);
    if !p.is_dir() {
        return Ok(false);
    }
    if is_bundle(p) {
        app.opener().reveal_item_in_dir(p).map_err(|e| e.to_string())?;
    } else {
        app.opener().open_path(&path, None::<&str>).map_err(|e| e.to_string())?;
    }
    Ok(true)
}

/// Paths of the files just dropped onto the page (macOS: from the drag pasteboard).
#[tauri::command]
fn dropped_paths() -> Vec<String> {
    dropped::drag_paths()
}

#[tauri::command]
async fn file_status(path: String) -> R<std::collections::HashMap<String, String>> {
    blocking(move || files::file_status(&path)).await
}

#[tauri::command]
async fn all_files(path: String) -> R<Vec<String>> {
    blocking(move || files::all_files(&path)).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangeList {
    changes: Vec<git::Change>,
    merge_base: Option<String>,
}

#[tauri::command]
async fn git_changes(path: String, base: Option<String>) -> R<ChangeList> {
    blocking(move || {
        let (changes, merge_base) = git::changes(&path, base.as_deref())?;
        Ok(ChangeList { changes, merge_base })
    })
    .await
}

#[tauri::command]
async fn git_show(path: String, rev: String, rel: String) -> R<Option<String>> {
    blocking(move || git::show(&path, &rev, &rel)).await
}

#[tauri::command]
async fn git_stage(path: String, rels: Vec<String>) -> R<()> {
    blocking(move || git::stage(&path, &rels)).await
}

#[tauri::command]
async fn git_unstage(path: String, rels: Vec<String>) -> R<()> {
    blocking(move || git::unstage(&path, &rels)).await
}

#[tauri::command]
async fn git_discard(path: String, rels: Vec<String>) -> R<()> {
    blocking(move || git::discard(&path, &rels)).await
}

#[tauri::command]
async fn search(path: String, query: String, regex: bool, case_sensitive: bool) -> R<Vec<git::Hit>> {
    blocking(move || git::search(&path, &query, regex, case_sensitive)).await
}

#[tauri::command]
async fn git_commit(path: String, message: String) -> R<String> {
    blocking(move || git::commit(&path, &message)).await
}

/// Snapshot of a worktree's working state, for "what did this session change?".
#[tauri::command]
async fn session_snapshot(path: String) -> R<snapshot::Snapshot> {
    blocking(move || snapshot::take(&path)).await
}

/// Files changed since the snapshot `tree`; the tree is the left side of their diffs.
#[tauri::command]
async fn changes_since(path: String, tree: String) -> R<ChangeList> {
    blocking(move || {
        let changes = snapshot::changes_since(&path, &tree)?;
        Ok(ChangeList {
            changes,
            merge_base: Some(tree),
        })
    })
    .await
}

/// `git branch -d`; `-D` only for a branch merged through a pull request that still points to
/// the checked commit `tip`.
#[tauri::command]
async fn delete_branch(repo: String, branch: String, tip: Option<String>) -> R<()> {
    blocking(move || cleanup::delete_branch(&repo, &branch, tip.as_deref())).await
}

/// Claude Code sessions (via SessionPulse status files) in the terminals with these shell pids.
#[tauri::command]
async fn claude_statuses(shells: Vec<u32>) -> Vec<claude::ClaudeStatus> {
    tauri::async_runtime::spawn_blocking(move || claude::statuses(&shells))
        .await
        .unwrap_or_default()
}

/// Subagents of a Claude Code session (its transcript folder under `~/.claude/projects`).
#[tauri::command]
async fn claude_subagents(session_id: String) -> Vec<subagents::SubagentInfo> {
    tauri::async_runtime::spawn_blocking(move || subagents::list(&session_id))
        .await
        .unwrap_or_default()
}

/// Complete transcript lines of a subagent from byte `offset`.
#[tauri::command]
async fn claude_subagent_read(session_id: String, agent_id: String, offset: u64) -> R<subagents::Chunk> {
    blocking(move || subagents::read(&session_id, &agent_id, offset)).await
}

/// Quits after the page has checked for unsaved edits. Sessions keep running in the daemon.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// macOS app menu. Linux gets none: a GTK menu bar would take Ctrl+C/V/Q from the shell.
#[cfg(target_os = "macos")]
fn menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    // Own menu without "Close Window" so Cmd+W reaches the page (closes a tab).
    let app_menu = Submenu::with_items(
        app,
        "ShellHarbor",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit ShellHarbor", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &MenuItem::with_id(app, "new-window", "New Window", true, Some("CmdOrCtrl+Shift+N"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &window])
}

fn main() {
    let builder = tauri::Builder::default();
    // Windows/Linux start a new process for a `shellharbor://` link: it hands the link to the
    // running app (deep-link feature) and exits. Must be the first plugin.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(label) = windows::primary(app) {
            windows::bring_to_front(app, &label);
        }
    }));
    let builder = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .on_window_event(windows::on_event);
    // No menu bar on Linux/Windows: it would take Ctrl+C/V from the shell.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu).on_menu_event(|app, ev| {
        if ev.id() == "quit" {
            // One window asks about unsaved edits in all windows, then calls quit_app.
            match windows::primary(app) {
                Some(label) => windows::emit_to_window(app, &label, "quit-requested", ()),
                None => app.exit(0),
            }
        } else if ev.id() == "new-window" {
            let _ = windows::open(app, None);
        }
    });
    builder
        .setup(|app| {
            app.manage(windows::WindowState::default());
            app.manage(DaemonClient::new(app.handle().clone()));
            app.manage(deeplink::DeepLinks::default());
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                // Installed builds register the scheme through the bundle; this covers AppImages
                // and unpacked builds.
                #[cfg(any(target_os = "windows", target_os = "linux"))]
                let _ = app.deep_link().register_all();
                let handle = app.handle().clone();
                app.deep_link()
                    .on_open_url(move |ev| deeplink::receive(&handle, ev.urls()));
                // Windows/Linux: a link that started the app is a launch argument (macOS sends
                // it as an event after setup).
                #[cfg(not(target_os = "macos"))]
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    deeplink::receive(app.handle(), urls);
                }
            }
            // Created here instead of from the config; the Web Inspector is a debug-build tool.
            // Further windows are restored by the page of "main" (see app/src/windows.ts).
            windows::open(app.handle(), Some("main".into()))?;
            notifications::init(app.handle());
            // Project settings and review marks moved into the repositories (`.shellharbor/`).
            let report = migration::run(&harbor_protocol::state_dir(), &migration::today());
            if report != migration::Report::default() {
                eprintln!("shellharbor: moved settings into .shellharbor/: {report:?}");
            }
            app.manage(ProjectStore::load(harbor_protocol::state_dir().join("projects.json")));
            app.manage(ReviewStore::default());
            app.manage(Arc::new(TrustStore::load(
                harbor_protocol::state_dir().join("trust.json"),
            )));
            app.manage(std::sync::Arc::new(integrations::Integrations::load(
                harbor_protocol::state_dir().join("integrations.json"),
            )));
            app.manage(std::sync::Arc::new(integrations::jira::JiraState::default()));
            app.manage(std::sync::Arc::new(
                integrations::automation_run::AutomationState::load(
                    harbor_protocol::state_dir().join("automation.json"),
                ),
            ));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            claude_statuses,
            claude_subagents,
            claude_subagent_read,
            worktree_defaults,
            list_sessions,
            create_session,
            attach_session,
            detach_session,
            write_session,
            resize_session,
            kill_session,
            set_session_meta,
            list_projects,
            add_project,
            remove_project,
            reorder_projects,
            set_worktree_order,
            set_project_commands,
            command_trusted,
            trust_command,
            run_saved_command,
            set_review_scope,
            review_state,
            mark_reviewed,
            list_worktrees,
            worktree_status,
            list_branches,
            suggest_worktree_path,
            add_worktree,
            remove_worktree,
            list_dir,
            read_file,
            write_file,
            file_mtime,
            is_pdf,
            allow_preview_file,
            allow_preview_folder,
            open_dir,
            dropped_paths,
            ports_alive,
            file_status,
            all_files,
            git_changes,
            git_show,
            git_stage,
            git_unstage,
            git_discard,
            search,
            git_commit,
            session_snapshot,
            changes_since,
            delete_branch,
            quit_app,
            deeplink::deep_link_ready,
            notifications::notify_native,
            windows::open_window,
            windows::window_state,
            windows::claim_tabs,
            windows::take_tab,
            windows::set_dirty,
            browser::web_open,
            browser::web_bounds,
            browser::web_visible,
            browser::web_navigate,
            browser::web_history,
            browser::web_close,
            integrations::integrations_list,
            integrations::gitea_save_host,
            integrations::gitea_remove_host,
            integrations::gitea_test,
            integrations::gitea_worktree,
            integrations::pulls::commands::gitea_pr_prepare,
            integrations::pulls::commands::create_pull_request,
            integrations::pulls::commands::gitea_review_comments,
            integrations::pulls::commands::merged_worktrees,
            integrations::jira::jira_sites,
            integrations::jira::jira_save_site,
            integrations::jira::jira_remove_site,
            integrations::jira::jira_test,
            integrations::jira::jira_worktree,
            integrations::jira::jira_search,
            integrations::jira::jira_transitions,
            integrations::jira::jira_transition,
            integrations::jira::jira_transition_to,
            integrations::jira::jira_comments,
            integrations::jira::jira_add_comment,
            integrations::jira::jira_label_author,
            integrations::jira::jira_ticket_file,
            integrations::automation_run::automation_settings,
            integrations::automation_run::automation_save_settings,
            integrations::automation_run::automation_recipe,
            integrations::automation_run::automation_trust,
            integrations::automation_run::automation_save_recipe,
            integrations::automation_run::automation_overview,
            integrations::automation_run::automation_poll,
            integrations::automation_run::automation_start,
            integrations::automation_run::automation_attach,
            integrations::automation_run::automation_dismiss,
            integrations::automation_run::automation_check,
            integrations::automation_run::automation_delivered,
            integrations::automation_run::automation_finish,
        ])
        .run(tauri::generate_context!())
        .expect("error while starting ShellHarbor");
}

#[cfg(test)]
mod tests {
    /// Names between `start` and the next `]` in `src`, without module paths and quotes.
    fn names(src: &str, start: &str) -> std::collections::BTreeSet<String> {
        let rest = &src[src.find(start).expect("list start") + start.len()..];
        rest[..rest.find(']').expect("list end")]
            .split(',')
            .map(|n| n.trim().trim_matches('"').rsplit("::").next().unwrap_or("").to_string())
            .filter(|n| !n.is_empty())
            .collect()
    }

    #[test]
    fn recognises_bundles_by_extension() {
        use std::path::Path;
        assert!(super::is_bundle(Path::new("/x/Tool.app")));
        assert!(super::is_bundle(Path::new("./Some.PrefPane")));
        assert!(super::is_bundle(Path::new("Setup.pkg")));
        assert!(!super::is_bundle(Path::new("/x/src")));
        assert!(!super::is_bundle(Path::new("/x/my.app.d")));
    }

    /// A command missing from the ACL manifest in build.rs would be refused at runtime.
    #[test]
    fn acl_manifest_lists_every_command() {
        let handler = names(include_str!("main.rs"), "generate_handler![");
        let manifest = names(include_str!("../build.rs"), "&[&str] = &[");
        assert_eq!(handler, manifest);
    }

    /// A command missing in the capability is denied at run time in the app.
    #[test]
    fn capability_allows_every_command() {
        let capability = include_str!("../capabilities/default.json");
        let missing: Vec<_> = names(include_str!("main.rs"), "generate_handler![")
            .into_iter()
            .filter(|c| !capability.contains(&format!("\"allow-{}\"", c.replace('_', "-"))))
            .collect();
        assert!(missing.is_empty(), "not in capabilities/default.json: {missing:?}");
    }
}
