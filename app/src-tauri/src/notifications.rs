//! Desktop notifications that open what they are about when clicked.
//!
//! On macOS the app bundle posts them through the UserNotifications framework: the request
//! identifier carries the sending window and the target (a session or a worktree), and the
//! notification center's delegate turns a click into the event `notification-open` for the
//! window that should show it, which it brings to the front. A binary outside an `.app` bundle
//! (`tauri dev`) cannot use that framework, and the user may deny it; then `notify_native` answers
//! `false` and the page falls back to the notification plugin (a click only activates the app).
//! Windows and Linux always use the plugin.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::windows::{self, Snapshot, WindowState};

/// What a notification is about.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Target {
    Session { id: harbor_protocol::SessionId },
    Worktree { path: String },
}

/// A notification of `window` about `target`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Click {
    pub window: String,
    pub target: Target,
}

/// Request identifier: a key, a tab, the click as JSON. The key of a session notification is
/// the session, so a newer one replaces the older one in the Notification Center; other
/// notifications get a key of their own (`seq`).
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn encode(click: &Click, seq: u64) -> String {
    let key = match &click.target {
        Target::Session { id } => format!("session-{id}"),
        Target::Worktree { .. } => format!("n-{seq}"),
    };
    format!("{key}\t{}", serde_json::to_string(click).unwrap_or_default())
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn decode(identifier: &str) -> Option<Click> {
    serde_json::from_str(identifier.split_once('\t')?.1).ok()
}

/// The window that opens a click: the one that shows the session's terminal, else the sender,
/// else "main", else any open window.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn route(snap: &Snapshot, click: &Click) -> Option<String> {
    let open = |l: &str| snap.windows.iter().any(|w| w == l);
    let owner = match &click.target {
        Target::Session { id } => snap.owners.get(&format!("term:{id}")).filter(|l| open(l)).cloned(),
        Target::Worktree { .. } => None,
    };
    owner
        .or_else(|| open(&click.window).then(|| click.window.clone()))
        .or_else(|| snap.windows.iter().find(|l| *l == "main").cloned())
        .or_else(|| snap.windows.first().cloned())
}

/// Brings the routed window to the front and tells its page what to open.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn open_click(app: &AppHandle, click: Click) {
    let snap = app.state::<WindowState>().snapshot();
    let Some(label) = route(&snap, &click) else {
        return;
    };
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    windows::emit_to_window(app, &label, "notification-open", click.target);
}

/// Installs the click handler; call once at startup.
pub fn init(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::init(app.clone());
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Posts a clickable notification; `false` if this platform or build cannot (use the plugin).
#[tauri::command]
pub async fn notify_native(window: tauri::Window, title: String, body: String, target: Target) -> bool {
    let click = Click {
        window: window.label().to_string(),
        target,
    };
    #[cfg(target_os = "macos")]
    {
        mac::send(&title, &body, &click).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body, click);
        false
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{decode, encode, open_click, Click};
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass};
    use objc2_foundation::{NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationDismissActionIdentifier,
        UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::AppHandle;
    use tokio::sync::oneshot;

    /// Set by `init` when the app runs from a bundle and the delegate is installed.
    static READY: OnceLock<()> = OnceLock::new();
    static SEQ: AtomicU64 = AtomicU64::new(0);

    define_class!(
        // SAFETY: NSObject has no subclassing requirements; the class does not implement Drop.
        #[unsafe(super(NSObject))]
        #[name = "ShellHarborNotificationDelegate"]
        #[ivars = AppHandle]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                done: &block2::DynBlock<dyn Fn()>,
            ) {
                let dismissed = unsafe {
                    response
                        .actionIdentifier()
                        .isEqualToString(UNNotificationDismissActionIdentifier)
                };
                if !dismissed {
                    let id = response.notification().request().identifier().to_string();
                    if let Some(click) = decode(&id) {
                        open_click(self.ivars(), click);
                    }
                }
                done.call(());
            }
        }
    );

    /// `UNUserNotificationCenter` raises an exception (abort) outside an app bundle.
    fn bundled() -> bool {
        let b = NSBundle::mainBundle();
        b.bundleIdentifier().is_some() && b.bundlePath().to_string().ends_with(".app")
    }

    pub fn init(app: AppHandle) {
        if !bundled() {
            return;
        }
        let delegate: Retained<Delegate> = {
            let this = Delegate::alloc().set_ivars(app);
            unsafe { msg_send![super(this), init] }
        };
        UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center keeps only a weak reference; the delegate lives as long as the app.
        std::mem::forget(delegate);
        let _ = READY.set(());
    }

    /// Asks for permission (the system prompts once), then posts; `false` if either fails.
    pub async fn send(title: &str, body: &str, click: &Click) -> bool {
        if READY.get().is_none() {
            return false;
        }
        let (tx, rx) = oneshot::channel();
        {
            let tx = Mutex::new(Some(tx));
            let block = RcBlock::new(move |granted: Bool, _err: *mut NSError| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(granted.as_bool());
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &block);
        }
        if !rx.await.unwrap_or(false) {
            return false;
        }
        let (tx, rx) = oneshot::channel();
        {
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(title));
            content.setBody(&NSString::from_str(body));
            // Unique across launches: a key from an earlier run must not replace its notification.
            let seq = (u64::from(std::process::id()) << 32) | SEQ.fetch_add(1, Ordering::Relaxed);
            let id = NSString::from_str(&encode(click, seq));
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
            let tx = Mutex::new(Some(tx));
            let block = RcBlock::new(move |err: *mut NSError| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(err.is_null());
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, Some(&block));
        }
        rx.await.unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn snap(windows: &[&str], owners: &[(&str, &str)]) -> Snapshot {
        Snapshot {
            owners: owners
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<BTreeMap<_, _>>(),
            windows: windows.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    fn session(window: &str, id: u64) -> Click {
        Click {
            window: window.into(),
            target: Target::Session { id },
        }
    }

    #[test]
    fn identifiers_round_trip() {
        let s = session("main-2", 7);
        let id = encode(&s, 3);
        assert!(id.starts_with("session-7\t"));
        assert_eq!(decode(&id), Some(s));
        let w = Click {
            window: "main".into(),
            target: Target::Worktree { path: "/r/a\tb".into() },
        };
        let id = encode(&w, 3);
        assert!(id.starts_with("n-3\t"));
        assert_eq!(decode(&id), Some(w));
        assert_eq!(decode("foreign"), None);
        assert_eq!(decode("x\tnot json"), None);
    }

    #[test]
    fn target_json_matches_the_page() {
        let json = serde_json::to_string(&Target::Session { id: 4 }).unwrap();
        assert_eq!(json, r#"{"kind":"session","id":4}"#);
        let t: Target = serde_json::from_str(r#"{"kind":"worktree","path":"/x"}"#).unwrap();
        assert_eq!(t, Target::Worktree { path: "/x".into() });
    }

    #[test]
    fn routes_to_the_window_that_shows_the_session() {
        let s = snap(&["main", "main-2"], &[("term:7", "main-2")]);
        assert_eq!(route(&s, &session("main", 7)).as_deref(), Some("main-2"));
        assert_eq!(route(&s, &session("main", 8)).as_deref(), Some("main"));
    }

    #[test]
    fn falls_back_when_the_sender_is_gone() {
        let s = snap(&["main-3", "main"], &[("term:7", "main-2")]);
        assert_eq!(route(&s, &session("main-2", 7)).as_deref(), Some("main"));
        let w = Click {
            window: "main-3".into(),
            target: Target::Worktree { path: "/x".into() },
        };
        assert_eq!(route(&s, &w).as_deref(), Some("main-3"));
        assert_eq!(
            route(&snap(&["main-4"], &[]), &session("main", 1)).as_deref(),
            Some("main-4")
        );
        assert_eq!(route(&snap(&[], &[]), &session("main", 1)), None);
    }
}
