//! Project settings that live in the repository: `.shellharbor/project.json` in the project's
//! main worktree and `.shellharbor/reviews.json` in every worktree. Meant to be committed;
//! ShellHarbor never adds them to `.gitignore` or `.git/info/exclude`.
//!
//! Files are written pretty-printed with a stable key order and a trailing newline, only when
//! the user changes something. A file that cannot be read as JSON is never overwritten: callers
//! get defaults plus a warning when reading and an error when saving.

use crate::projects::{ReviewScope, SavedCommand};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

/// Folder in a worktree for files ShellHarbor writes into the repository.
pub const DIR: &str = ".shellharbor";
pub const PROJECT_FILE: &str = "project.json";
pub const REVIEWS_FILE: &str = "reviews.json";
const VERSION: u32 = 1;

/// `.shellharbor/project.json`. Field order is the order in the file.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ProjectSettings {
    pub version: u32,
    #[serde(default)]
    pub review: ReviewScope,
    #[serde(default)]
    pub commands: Vec<SavedCommand>,
    /// Reserved for later use; kept as it is.
    #[serde(default)]
    pub automation: serde_json::Value,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        ProjectSettings {
            version: VERSION,
            review: ReviewScope::default(),
            commands: Vec::new(),
            automation: serde_json::Value::Null,
        }
    }
}

impl ProjectSettings {
    /// Nothing worth a file: no review settings, no commands, no automation.
    pub fn is_empty(&self) -> bool {
        self.review == ReviewScope::default() && self.commands.is_empty() && self.automation.is_null()
    }
}

/// `.shellharbor/reviews.json`: file (relative to the worktree) → content fingerprint.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ReviewMarks {
    pub version: u32,
    #[serde(default)]
    pub files: BTreeMap<String, String>,
}

impl Default for ReviewMarks {
    fn default() -> Self {
        ReviewMarks {
            version: VERSION,
            files: BTreeMap::new(),
        }
    }
}

pub fn project_file(root: &Path) -> PathBuf {
    root.join(DIR).join(PROJECT_FILE)
}

pub fn reviews_file(worktree: &Path) -> PathBuf {
    worktree.join(DIR).join(REVIEWS_FILE)
}

/// A path relative to the worktree that stays inside it (no absolute paths, no `..`).
pub fn is_relative_inside(rel: &str) -> bool {
    let p = Path::new(rel);
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.starts_with('\\')
        && rel.as_bytes().get(1) != Some(&b':')
        && p.components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

/// Refuses symbolic links on the way from `base` to `base/rel` (each component, up to `rel`
/// itself): a repository can bring links that point outside it, and ShellHarbor neither writes
/// through them nor reads files behind them. Missing parts are fine.
pub fn reject_links(base: &Path, rel: &Path) -> Result<(), String> {
    let mut path = base.to_path_buf();
    let mut shown = PathBuf::new();
    for part in rel.components() {
        path.push(part);
        shown.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(format!(
                    "{} is a symbolic link; ShellHarbor does not follow it",
                    shown.display()
                ))
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("{}: {e}", shown.display())),
        }
    }
    Ok(())
}

/// Reads a versioned settings file. `Ok(None)`: missing. `Err`: unreadable, broken or of a newer
/// version, with a message for the user.
fn read<T: for<'de> Deserialize<'de>>(file: &Path) -> Result<Option<T>, String> {
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", shown(file))),
    };
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("{} is not valid JSON: {e}", shown(file)))?;
    match value.get("version").and_then(|v| v.as_u64()) {
        Some(v) if v == VERSION as u64 => {}
        Some(v) => {
            return Err(format!(
                "{} has version {v}, this ShellHarbor reads version {VERSION}",
                shown(file)
            ))
        }
        None => return Err(format!("{} has no \"version\"", shown(file))),
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| format!("{} is not valid: {e}", shown(file)))
}

/// `.shellharbor/<name>` for messages: no absolute path in the UI or logs.
fn shown(file: &Path) -> String {
    let name = file.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
    format!("{DIR}/{name}")
}

/// Pretty JSON with a trailing newline, written atomically. `file` is `<base>/.shellharbor/<name>`;
/// symbolic links there are refused, and the temp file is always created new.
fn write<T: Serialize>(file: &Path, value: &T) -> Result<(), String> {
    use std::io::Write;
    let dir = file.parent().ok_or("No folder")?;
    let base = dir.parent().ok_or("No folder")?;
    let name = file.file_name().ok_or("No file name")?;
    let tmp = file.with_extension("json.tmp");
    let tmp_name = tmp.file_name().ok_or("No file name")?;
    for f in [name, tmp_name] {
        reject_links(base, &Path::new(DIR).join(f))?;
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", shown(dir)))?;
    let mut text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    text.push('\n');
    // A temp file left over from a crash (checked above: not a link) is replaced.
    match std::fs::remove_file(&tmp) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("{}: {e}", shown(&tmp))),
        _ => {}
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(|e| format!("{}: {e}", shown(file)))?;
    std::fs::rename(&tmp, file).map_err(|e| format!("{}: {e}", shown(file)))
}

/// The project's settings, defaults if the file is missing; with a warning (and defaults) if it
/// cannot be read.
pub fn load_project(root: &Path) -> (ProjectSettings, Option<String>) {
    match read(&project_file(root)) {
        Ok(s) => (s.unwrap_or_default(), None),
        Err(e) => (ProjectSettings::default(), Some(e)),
    }
}

/// Reads the settings, lets `change` edit them and writes the result. Refuses to touch a broken
/// file; writes nothing when there is no file and the result would be empty.
pub fn update_project(root: &Path, change: impl FnOnce(&mut ProjectSettings)) -> Result<ProjectSettings, String> {
    let file = project_file(root);
    let existing = read::<ProjectSettings>(&file).map_err(not_overwritten)?;
    let exists = existing.is_some();
    let mut s = existing.unwrap_or_default();
    change(&mut s);
    s.version = VERSION;
    if exists || !s.is_empty() {
        write(&file, &s)?;
    }
    Ok(s)
}

/// Writes the settings only if the project has no file yet (used by the migration).
/// `Ok(false)`: a file already exists (it wins) or there is nothing to store.
pub fn create_project(root: &Path, s: &ProjectSettings) -> Result<bool, String> {
    let file = project_file(root);
    if file.exists() || s.is_empty() {
        return Ok(false);
    }
    write(&file, s)?;
    Ok(true)
}

/// Review marks of a worktree; empty if the file is missing or broken (`Err` tells which).
pub fn load_reviews(worktree: &Path) -> Result<ReviewMarks, String> {
    Ok(read(&reviews_file(worktree))?.unwrap_or_default())
}

/// Reads the marks, lets `change` edit them and writes the result. Refuses to touch a broken
/// file; drops entries that are not plain relative paths; writes nothing when there is no file
/// and no marks.
pub fn update_reviews(worktree: &Path, change: impl FnOnce(&mut BTreeMap<String, String>)) -> Result<(), String> {
    let file = reviews_file(worktree);
    let existing = read::<ReviewMarks>(&file).map_err(not_overwritten)?;
    let exists = existing.is_some();
    let mut m = existing.unwrap_or_default();
    change(&mut m.files);
    m.files.retain(|rel, _| is_relative_inside(rel));
    m.version = VERSION;
    if exists || !m.files.is_empty() {
        write(&file, &m)?;
    }
    Ok(())
}

fn not_overwritten(e: String) -> String {
    format!("{e}. ShellHarbor does not overwrite it; fix or delete the file first.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ReviewMode;

    fn settings() -> ProjectSettings {
        ProjectSettings {
            review: ReviewScope {
                mode: ReviewMode::Include,
                templates: vec!["dotnet".into()],
                patterns: vec!["src/".into()],
            },
            commands: vec![SavedCommand {
                name: "Tests".into(),
                command: "npm test".into(),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn project_file_round_trips_with_stable_layout() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(load_project(root), (ProjectSettings::default(), None));
        let s = settings();
        let saved = update_project(root, |x| *x = s.clone()).unwrap();
        assert_eq!(saved, s);
        let text = std::fs::read_to_string(project_file(root)).unwrap();
        assert_eq!(
            text,
            "{\n  \"version\": 1,\n  \"review\": {\n    \"mode\": \"include\",\n    \"templates\": [\n      \"dotnet\"\n    ],\n    \"patterns\": [\n      \"src/\"\n    ]\n  },\n  \"commands\": [\n    {\n      \"name\": \"Tests\",\n      \"command\": \"npm test\"\n    }\n  ],\n  \"automation\": null\n}\n"
        );
        assert_eq!(load_project(root), (s, None));
    }

    #[test]
    fn automation_is_kept_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join(DIR)).unwrap();
        std::fs::write(
            project_file(root),
            r#"{"version":1,"automation":{"z":1,"a":[true]},"future":"ignored"}"#,
        )
        .unwrap();
        let (s, warn) = load_project(root);
        assert_eq!(warn, None);
        assert_eq!(s.automation, serde_json::json!({"a": [true], "z": 1}));
        update_project(root, |x| x.commands.clear()).unwrap();
        let text = std::fs::read_to_string(project_file(root)).unwrap();
        assert!(text.contains("\"automation\": {\n    \"a\": [\n      true\n    ],\n    \"z\": 1\n  }"));
    }

    #[test]
    fn broken_file_gives_defaults_a_warning_and_is_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join(DIR)).unwrap();
        for broken in [
            "{ nope",
            r#"{"version":2}"#,
            r#"{"review":{}}"#,
            r#"{"version":1,"commands":3}"#,
        ] {
            std::fs::write(project_file(root), broken).unwrap();
            let (s, warn) = load_project(root);
            assert_eq!(s, ProjectSettings::default());
            let warn = warn.expect(broken);
            assert!(warn.starts_with(".shellharbor/project.json"), "{warn}");
            assert!(!warn.contains(&root.to_string_lossy().to_string()));
            assert!(update_project(root, |x| x.commands.clear()).is_err());
            assert_eq!(std::fs::read_to_string(project_file(root)).unwrap(), broken);
        }
    }

    #[test]
    fn nothing_is_written_for_empty_settings() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        update_project(root, |x| x.commands.clear()).unwrap();
        assert!(!root.join(DIR).exists());
        assert!(!create_project(root, &ProjectSettings::default()).unwrap());
        assert!(!root.join(DIR).exists());
        // An existing file is updated even when it becomes empty.
        assert!(create_project(root, &settings()).unwrap());
        assert!(!create_project(root, &ProjectSettings::default()).unwrap());
        update_project(root, |x| *x = ProjectSettings::default()).unwrap();
        assert_eq!(load_project(root), (ProjectSettings::default(), None));
        assert!(project_file(root).exists());
    }

    #[test]
    fn review_marks_are_sorted_and_relative_only() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path();
        update_reviews(wt, |m| {
            m.insert("src/b.rs".into(), "2".into());
            m.insert("a.rs".into(), "1".into());
            m.insert("/etc/passwd".into(), "x".into());
            m.insert("../outside".into(), "x".into());
            m.insert(wt.join("abs").to_string_lossy().into(), "x".into());
        })
        .unwrap();
        let text = std::fs::read_to_string(reviews_file(wt)).unwrap();
        assert_eq!(
            text,
            "{\n  \"version\": 1,\n  \"files\": {\n    \"a.rs\": \"1\",\n    \"src/b.rs\": \"2\"\n  }\n}\n"
        );
        std::fs::write(reviews_file(wt), "[").unwrap();
        assert!(load_reviews(wt).is_err());
        assert!(update_reviews(wt, |m| m.clear()).is_err());
        assert_eq!(std::fs::read_to_string(reviews_file(wt)).unwrap(), "[");
    }

    #[test]
    fn relative_paths() {
        assert!(is_relative_inside("a/b.rs"));
        assert!(is_relative_inside(".shellharbor/x"));
        for bad in ["", "/a", "\\a", "../a", "a/../../b", "C:\\x"] {
            assert!(!is_relative_inside(bad), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_rejected() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let (wt, outside) = (dir.path().join("wt"), dir.path().join("outside"));
        std::fs::create_dir_all(wt.join(DIR)).unwrap();
        std::fs::create_dir(&outside).unwrap();
        assert!(reject_links(&wt, Path::new(".shellharbor/missing/x")).is_ok());
        symlink(outside.join("rc"), wt.join(DIR).join("q.md")).unwrap();
        let e = reject_links(&wt, Path::new(".shellharbor/q.md")).unwrap_err();
        assert!(
            e.contains(".shellharbor/q.md") && !e.contains(&*dir.path().to_string_lossy()),
            "{e}"
        );
        let other = dir.path().join("other");
        std::fs::create_dir(&other).unwrap();
        symlink(&outside, other.join(DIR)).unwrap();
        assert!(reject_links(&other, Path::new(".shellharbor/q.md")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn writes_do_not_follow_links() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let (wt, rc) = (dir.path().join("wt"), dir.path().join("rc"));
        std::fs::create_dir_all(wt.join(DIR)).unwrap();
        std::fs::write(&rc, "keep\n").unwrap();
        // A leftover temp file that points outside.
        symlink(&rc, wt.join(DIR).join("reviews.json.tmp")).unwrap();
        assert!(update_reviews(&wt, |m| {
            m.insert("a.rs".into(), "1".into());
        })
        .is_err());
        assert_eq!(std::fs::read_to_string(&rc).unwrap(), "keep\n");
        // The target itself is a link.
        std::fs::remove_file(wt.join(DIR).join("reviews.json.tmp")).unwrap();
        symlink(&rc, reviews_file(&wt)).unwrap();
        assert!(update_reviews(&wt, |m| {
            m.insert("a.rs".into(), "1".into());
        })
        .is_err());
        assert_eq!(std::fs::read_to_string(&rc).unwrap(), "keep\n");
        // `.shellharbor` is a link to a folder outside.
        let (other, out) = (dir.path().join("other"), dir.path().join("out"));
        std::fs::create_dir_all(&other).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        symlink(&out, other.join(DIR)).unwrap();
        assert!(update_project(&other, |s| *s = settings()).is_err());
        assert!(std::fs::read_dir(&out).unwrap().next().is_none());
    }
}
