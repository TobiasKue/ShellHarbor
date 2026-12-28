//! Several app windows ("main", "main-2", …). Each window has its own page, sidebar and daemon
//! connection; the dock layout is shared through the page's localStorage (see app/src/sync.ts).
//!
//! A terminal or browser tab is shown by at most one window at a time: every window tells which
//! tabs it would show (`claim_tabs`), the first one gets the tab, the others show a hint with
//! "Show here" (`take_tab`). Browser tabs are child webviews and must live in exactly one window,
//! terminals would otherwise get input and resizes from two windows.
//!
//! Browser tab webviews (label `web-<id>`) never match `is_app_window`, so they get no events
//! and no capability (capabilities/default.json lists `main` and `main-*`).

use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, EventTarget, Manager};

type R<T> = Result<T, String>;

/// "main" or "main-<n>".
pub fn is_app_window(label: &str) -> bool {
    label == "main"
        || label
            .strip_prefix("main-")
            .is_some_and(|n| !n.is_empty() && n.len() <= 6 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Smallest free label "main-<n>" with n ≥ 2.
pub fn next_label<'a>(existing: impl IntoIterator<Item = &'a str>) -> String {
    let taken: BTreeSet<&str> = existing.into_iter().collect();
    (2..)
        .map(|n| format!("main-{n}"))
        .find(|l| !taken.contains(l.as_str()))
        .unwrap()
}

/// Sent to every app window as event `windows` whenever ownership, open windows or focus change.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    /// Tab key (`term:<id>`, `web:<id>`) → window label that shows it.
    pub owners: BTreeMap<String, String>,
    /// Open app windows.
    pub windows: Vec<String>,
    /// Focused app window, if any.
    pub focused: Option<String>,
    /// Windows with unsaved edits.
    pub dirty: Vec<String>,
}

/// Who shows which tab. Pure bookkeeping; the Tauri glue is below.
#[derive(Default, Debug)]
pub struct Claims {
    wants: BTreeMap<String, BTreeSet<String>>,
    owners: BTreeMap<String, String>,
    focused: Option<String>,
    dirty: BTreeSet<String>,
}

impl Claims {
    pub fn add_window(&mut self, label: &str) {
        self.wants.entry(label.to_string()).or_default();
    }

    /// The window would show these tabs now. Free tabs become its own; tabs it no longer shows go
    /// to another window that wants them.
    pub fn claim(&mut self, label: &str, keys: impl IntoIterator<Item = String>) {
        let keys: BTreeSet<String> = keys.into_iter().collect();
        for k in &keys {
            self.owners.entry(k.clone()).or_insert_with(|| label.to_string());
        }
        self.wants.insert(label.to_string(), keys);
        self.release(label, false);
    }

    /// "Show here": the window takes the tab from whoever has it.
    pub fn take(&mut self, label: &str, key: &str) {
        self.wants.entry(label.to_string()).or_default().insert(key.to_string());
        self.owners.insert(key.to_string(), label.to_string());
    }

    pub fn remove_window(&mut self, label: &str) {
        self.wants.remove(label);
        self.dirty.remove(label);
        if self.focused.as_deref() == Some(label) {
            self.focused = None;
        }
        self.release(label, true);
    }

    pub fn set_focus(&mut self, label: &str, focused: bool) {
        if focused {
            self.focused = Some(label.to_string());
        } else if self.focused.as_deref() == Some(label) {
            self.focused = None;
        }
    }

    pub fn set_dirty(&mut self, label: &str, dirty: bool) {
        if dirty {
            self.dirty.insert(label.to_string());
        } else {
            self.dirty.remove(label);
        }
    }

    /// Hands tabs of `label` it does not want (all if `all`) to the first other window that wants them.
    fn release(&mut self, label: &str, all: bool) {
        let mine = self.wants.get(label).cloned().unwrap_or_default();
        let gone: Vec<String> = self
            .owners
            .iter()
            .filter(|(k, o)| o.as_str() == label && (all || !mine.contains(*k)))
            .map(|(k, _)| k.clone())
            .collect();
        for k in gone {
            let heir = self
                .wants
                .iter()
                .find(|(l, w)| l.as_str() != label && w.contains(&k))
                .map(|(l, _)| l.clone());
            match heir {
                Some(h) => self.owners.insert(k, h),
                None => self.owners.remove(&k),
            };
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            owners: self.owners.clone(),
            windows: self.wants.keys().cloned().collect(),
            focused: self.focused.clone(),
            dirty: self.dirty.iter().cloned().collect(),
        }
    }
}

#[derive(Default)]
pub struct WindowState(Mutex<Claims>);

impl WindowState {
    pub fn snapshot(&self) -> Snapshot {
        self.0.lock().unwrap().snapshot()
    }

    fn with(&self, app: &AppHandle, f: impl FnOnce(&mut Claims)) {
        let snap = {
            let mut c = self.0.lock().unwrap();
            f(&mut c);
            c.snapshot()
        };
        broadcast(app, &snap);
    }
}

fn broadcast(app: &AppHandle, snap: &Snapshot) {
    let _ = app.emit_filter("windows", snap, |t| match t {
        EventTarget::Any => true,
        EventTarget::WebviewWindow { label } | EventTarget::Webview { label } | EventTarget::Window { label } => {
            is_app_window(label)
        }
        _ => false,
    });
}

/// Sends an event only to one app window (its page listens with the window as target).
pub fn emit_to_window<S: Serialize + Clone>(app: &AppHandle, label: &str, event: &str, payload: S) {
    let _ = app.emit_to(EventTarget::webview_window(label), event, payload);
}

/// Opens an app window. `label` restores a window from the last run; without it the next free
/// label is used. A window with that label that is already open stays as it is (restoring
/// again after a reload of "main" changes nothing).
pub fn open(app: &AppHandle, label: Option<String>) -> R<String> {
    let label = match label {
        Some(l) if is_app_window(&l) => l,
        Some(l) => return Err(format!("Invalid window label: {l}")),
        None => next_label(app.webview_windows().keys().map(String::as_str)),
    };
    if app.get_webview_window(&label).is_some() {
        return Ok(label);
    }
    let mut config = app.config().app.windows.first().cloned().ok_or("No window in config")?;
    config.label = label.clone();
    if cfg!(windows) {
        // The page draws its own title bar there (app/src/TitleBar.tsx).
        config.decorations = false;
    }
    tauri::WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| e.to_string())?
        .devtools(cfg!(debug_assertions))
        .build()
        .map_err(|e| e.to_string())?;
    app.state::<WindowState>().with(app, |c| c.add_window(&label));
    Ok(label)
}

/// Window bookkeeping for focus and close; called from the app's window event handler.
pub fn on_event(window: &tauri::Window, ev: &tauri::WindowEvent) {
    let label = window.label().to_string();
    if !is_app_window(&label) {
        return;
    }
    let app = window.app_handle();
    let state = app.state::<WindowState>();
    match ev {
        tauri::WindowEvent::Focused(f) => state.with(app, |c| c.set_focus(&label, *f)),
        tauri::WindowEvent::Destroyed => {
            state.with(app, |c| c.remove_window(&label));
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                app.state::<crate::daemon::DaemonClient>().close(&label).await;
            });
        }
        _ => {}
    }
}

/// Shows, un-minimizes and focuses an app window (and the app, if it was hidden).
pub fn bring_to_front(app: &AppHandle, label: &str) {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The window that answers app-wide requests (quit, links): the focused one, else "main", else any.
pub fn primary(app: &AppHandle) -> Option<String> {
    let snap = app.state::<WindowState>().0.lock().unwrap().snapshot();
    snap.focused
        .or_else(|| snap.windows.iter().find(|l| *l == "main").cloned())
        .or_else(|| snap.windows.first().cloned())
}

#[tauri::command]
pub fn open_window(app: AppHandle, label: Option<String>) -> R<String> {
    open(&app, label)
}

#[tauri::command]
pub fn window_state(app: AppHandle, window: tauri::Window) -> Snapshot {
    let state = app.state::<WindowState>();
    let mut c = state.0.lock().unwrap();
    if is_app_window(window.label()) {
        c.add_window(window.label());
    }
    c.snapshot()
}

#[tauri::command]
pub fn claim_tabs(app: AppHandle, window: tauri::Window, keys: Vec<String>) {
    app.state::<WindowState>().with(&app, |c| c.claim(window.label(), keys));
}

#[tauri::command]
pub fn take_tab(app: AppHandle, window: tauri::Window, key: String) {
    app.state::<WindowState>().with(&app, |c| c.take(window.label(), &key));
}

#[tauri::command]
pub fn set_dirty(app: AppHandle, window: tauri::Window, dirty: bool) {
    app.state::<WindowState>()
        .with(&app, |c| c.set_dirty(window.label(), dirty));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(k: &[&str]) -> Vec<String> {
        k.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn labels() {
        assert!(is_app_window("main"));
        assert!(is_app_window("main-2"));
        assert!(!is_app_window("main-"));
        assert!(!is_app_window("main-x"));
        assert!(!is_app_window("web-main"));
        assert!(!is_app_window("web-w1"));
        assert_eq!(next_label(["main"]), "main-2");
        assert_eq!(next_label(["main", "main-2", "main-4", "web-x"]), "main-3");
        assert_eq!(next_label([]), "main-2");
    }

    #[test]
    fn first_claim_wins_and_release_passes_on() {
        let mut c = Claims::default();
        c.claim("main", keys(&["term:1", "web:a"]));
        c.claim("main-2", keys(&["term:1", "term:2"]));
        let s = c.snapshot();
        assert_eq!(s.owners["term:1"], "main");
        assert_eq!(s.owners["term:2"], "main-2");
        assert_eq!(s.owners["web:a"], "main");
        // main switches worktree: term:1 goes to main-2, which still shows it; web:a is free.
        c.claim("main", keys(&["term:9"]));
        let s = c.snapshot();
        assert_eq!(s.owners["term:1"], "main-2");
        assert!(!s.owners.contains_key("web:a"));
        assert_eq!(s.owners["term:9"], "main");
    }

    #[test]
    fn take_and_close() {
        let mut c = Claims::default();
        c.claim("main", keys(&["term:1"]));
        c.claim("main-2", keys(&["term:1"]));
        c.take("main-2", "term:1");
        assert_eq!(c.snapshot().owners["term:1"], "main-2");
        // main still wants it: re-claiming does not take it back.
        c.claim("main", keys(&["term:1"]));
        assert_eq!(c.snapshot().owners["term:1"], "main-2");
        c.set_focus("main-2", true);
        c.set_dirty("main-2", true);
        c.remove_window("main-2");
        let s = c.snapshot();
        assert_eq!(s.owners["term:1"], "main");
        assert_eq!(s.windows, vec!["main".to_string()]);
        assert_eq!(s.focused, None);
        assert!(s.dirty.is_empty());
    }

    #[test]
    fn focus_moves() {
        let mut c = Claims::default();
        c.set_focus("main", true);
        c.set_focus("main-2", true);
        c.set_focus("main", false);
        assert_eq!(c.snapshot().focused.as_deref(), Some("main-2"));
    }
}
