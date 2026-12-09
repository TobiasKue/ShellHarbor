//! Browser tabs as native child webviews of an app window (Tauri `unstable`), so pages that
//! refuse iframes still load. A tab lives in the window that shows it (see windows.rs); when
//! another window takes it over, the webview is moved there (`reparent`), never created twice.
//!
//! Security: the child webviews load arbitrary sites. Three independent checks keep them away
//! from the app: (1) build.rs registers every app command in an app ACL manifest, and the only
//! capability that allows them (capabilities/default.json) is bound to the webview labels "main"
//! and "main-*", so a `web-*` webview is refused by label; (2) remote origins never reach any
//! command without a `remote` capability; (3) navigation to the app's own origins (tauri://,
//! asset://, the dev server) is refused, so no child ever runs as a local page.

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewUrl, Window};

type R<T> = Result<T, String>;

/// Rectangle in the window's logical coordinates (CSS pixels of the main page).
#[derive(Deserialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub page_height: f64,
}

/// Sent to the page of the hosting window as event `web-nav` when a browser tab's URL or title changes.
#[derive(Serialize, Clone, Debug)]
struct WebNav {
    id: String,
    url: Option<String>,
    title: Option<String>,
}

/// Webview label of a browser tab; ids come from the page, so only a safe alphabet passes.
fn label(id: &str) -> R<String> {
    let ok = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(format!("web-{id}"))
    } else {
        Err(format!("Invalid browser id: {id}"))
    }
}

/// Hosts that WebView2/Android map to the app's own protocols.
const APP_HOSTS: [&str; 3] = ["tauri.localhost", "asset.localhost", "ipc.localhost"];

/// May a browser tab show this URL? Only web pages, never the app's own origins.
fn allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        // Also checked for subframes: srcdoc/data frames are fine, blobs count as their origin.
        "about" | "data" => true,
        "blob" => Url::parse(url.path()).is_ok_and(|inner| inner.scheme() != "blob" && allowed(&inner, dev_url)),
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            !APP_HOSTS.contains(&host) && dev_url.is_none_or(|d| d.origin() != url.origin())
        }
        _ => false,
    }
}

fn dev_url(app: &AppHandle) -> Option<Url> {
    if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    }
}

fn parse(app: &AppHandle, url: &str) -> R<Url> {
    let u: Url = url.parse().map_err(|e| format!("{url}: {e}"))?;
    if allowed(&u, dev_url(app).as_ref()) {
        Ok(u)
    } else {
        Err(format!("Not allowed in a browser tab: {url}"))
    }
}

fn get(app: &AppHandle, id: &str) -> R<Webview> {
    app.get_webview(&label(id)?)
        .ok_or_else(|| format!("No browser tab {id}"))
}

/// Tells the window that hosts the tab (it may have moved since creation).
fn emit(app: &AppHandle, wv: &Webview, nav: WebNav) {
    crate::windows::emit_to_window(app, wv.window().label(), "web-nav", nav);
}

/// Where a browser tab goes in window coordinates. The slot rect is in the page's CSS pixels;
/// the page's viewport can start below the top of its view (on recent macOS the web view reaches
/// under the title bar and insets its content), so the difference between view and viewport
/// height is added. wry places child webviews relative to the window's content view. On Linux
/// (webkit2gtk) view and viewport coincide, so no inset is applied there.
fn window_rect(window: &Window, rect: &Rect) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let mut inset = 0.0;
    let main = window
        .app_handle()
        .get_webview(window.label())
        .filter(|_| cfg!(target_os = "macos"));
    if let Some(main) = main {
        let scale = main.window().scale_factor().unwrap_or(1.0);
        if let Ok(b) = main.bounds() {
            let view_h = b.size.to_logical::<f64>(scale).height;
            if rect.page_height > 0.0 {
                inset = (view_h - rect.page_height).max(0.0);
            }
        }
    }
    (
        LogicalPosition::new(rect.x, rect.y + inset),
        LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)),
    )
}

fn place(window: &Window, wv: &Webview, rect: &Rect) -> R<()> {
    let (position, size) = window_rect(window, rect);
    wv.set_bounds(tauri::Rect {
        position: position.into(),
        size: size.into(),
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn web_open(app: AppHandle, window: Window, id: String, url: String, rect: Rect) -> R<()> {
    let label = label(&id)?;
    if let Some(wv) = app.get_webview(&label) {
        if wv.window().label() != window.label() {
            wv.reparent(&window).map_err(|e| e.to_string())?;
        }
        return place(&window, &wv, &rect);
    }
    let target = parse(&app, &url)?;
    let dev = dev_url(&app);
    let (a1, a2, a3) = (app.clone(), app.clone(), app.clone());
    let (id1, id2, id3) = (id.clone(), id.clone(), id.clone());
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(target))
        .on_navigation(move |u| allowed(u, dev.as_ref()))
        .on_page_load(move |wv, p| {
            if p.event() == PageLoadEvent::Finished || p.event() == PageLoadEvent::Started {
                emit(
                    &a1,
                    &wv,
                    WebNav {
                        id: id1.clone(),
                        url: Some(p.url().to_string()),
                        title: None,
                    },
                );
            }
        })
        .on_document_title_changed(move |wv, title| {
            // Single-page apps change the URL without a load; the title change is the hint.
            emit(
                &a2,
                &wv,
                WebNav {
                    id: id2.clone(),
                    url: wv.url().ok().map(|u| u.to_string()),
                    title: Some(title),
                },
            );
        })
        .on_new_window(move |u, _| {
            // target=_blank and window.open: show the page in the same tab.
            if let Ok(wv) = get(&a3, &id3) {
                if allowed(&u, dev_url(&a3).as_ref()) {
                    let _ = wv.navigate(u);
                }
            }
            NewWindowResponse::Deny
        });
    let (pos, size) = window_rect(&window, &rect);
    window.add_child(builder, pos, size).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn web_bounds(app: AppHandle, window: Window, id: String, rect: Rect) -> R<()> {
    let wv = get(&app, &id)?;
    if wv.window().label() != window.label() {
        return Ok(()); // moved to another window meanwhile
    }
    place(&window, &wv, &rect)
}

#[tauri::command]
pub async fn web_visible(app: AppHandle, window: Window, id: String, visible: bool) -> R<()> {
    let wv = get(&app, &id)?;
    if wv.window().label() != window.label() {
        return Ok(());
    }
    if visible { wv.show() } else { wv.hide() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn web_navigate(app: AppHandle, id: String, url: String) -> R<()> {
    let target = parse(&app, &url)?;
    get(&app, &id)?.navigate(target).map_err(|e| e.to_string())
}

/// Back, forward or reload, run inside the page.
#[tauri::command]
pub async fn web_history(app: AppHandle, id: String, action: String) -> R<()> {
    let js = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        _ => return Err(format!("Unknown action: {action}")),
    };
    get(&app, &id)?.eval(js).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn web_close(app: AppHandle, id: String) -> R<()> {
    match app.get_webview(&label(&id)?) {
        Some(wv) => wv.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        s.parse().unwrap()
    }

    #[test]
    fn labels_only_from_safe_ids() {
        assert_eq!(label("w1a-_Z").unwrap(), "web-w1a-_Z");
        assert!(label("").is_err());
        assert!(label("../main").is_err());
        assert!(label("a b").is_err());
    }

    #[test]
    fn only_web_pages_and_never_app_origins() {
        let dev = u("http://localhost:1420");
        assert!(allowed(&u("https://example.com/x"), None));
        assert!(allowed(&u("http://localhost:3000/"), Some(&dev)));
        assert!(allowed(&u("about:blank"), None));
        assert!(allowed(&u("blob:https://example.com/1234"), None));
        assert!(!allowed(&u("blob:http://localhost:1420/1234"), Some(&dev)));
        assert!(!allowed(&u("blob:tauri://localhost/1234"), None));
        assert!(!allowed(&u("http://localhost:1420/index.html"), Some(&dev)));
        assert!(!allowed(&u("tauri://localhost/"), None));
        assert!(!allowed(&u("asset://localhost/etc/passwd"), None));
        assert!(!allowed(&u("ipc://localhost/x"), None));
        assert!(!allowed(&u("http://tauri.localhost/"), None));
        assert!(!allowed(&u("file:///etc/passwd"), None));
        assert!(!allowed(&u("javascript:alert(1)"), None));
    }
}
