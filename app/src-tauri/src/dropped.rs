//! Paths of files dropped onto a terminal.
//!
//! Native drag and drop is off for the webview (`dragDropEnabled: false`) so that tabs and the
//! sidebar can use HTML drag and drop. A file dropped from the Finder then reaches the page only as
//! a `File` without its path; on macOS the path is still on the system's drag pasteboard, which
//! keeps the last drag until the next one starts.

/// File paths of the current (or last) drag on macOS; empty elsewhere.
#[cfg(target_os = "macos")]
pub fn drag_paths() -> Vec<String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardNameDrag, NSPasteboardTypeFileURL};
    let pb = unsafe { NSPasteboard::pasteboardWithName(NSPasteboardNameDrag) };
    let Some(items) = pb.pasteboardItems() else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|item| unsafe { item.stringForType(NSPasteboardTypeFileURL) })
        .filter_map(|s| file_url_to_path(&s.to_string()))
        .collect()
}

#[cfg(not(target_os = "macos"))]
pub fn drag_paths() -> Vec<String> {
    vec![]
}

/// `file:///Users/a/My%20File.png` → `/Users/a/My File.png`.
#[cfg(any(target_os = "macos", all(test, unix)))]
fn file_url_to_path(url: &str) -> Option<String> {
    let u = tauri::Url::parse(url).ok()?;
    let p = u.to_file_path().ok()?;
    Some(p.to_string_lossy().into_owned())
}

// The example paths are POSIX paths.
#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn file_urls_become_paths() {
        assert_eq!(
            file_url_to_path("file:///Users/a/My%20File.png").as_deref(),
            Some("/Users/a/My File.png")
        );
        assert_eq!(file_url_to_path("https://example.com/x"), None);
    }
}
