//! One-time move of project settings and review marks from the app state into the
//! repositories (`.shellharbor/`, see `repo_settings.rs`). Runs on every start and does
//! nothing once the app state holds no `review`/`commands` and no `reviews.json`.
//!
//! Before changing a state file it is copied to `<name>.bak-<YYYY-MM-DD>` in the state
//! directory. A repository that already has `.shellharbor/project.json` keeps it; entries that
//! could not be written stay in the app state and are tried again on the next start.

use crate::projects::{ReviewScope, SavedCommand};
use crate::repo_settings::{self, ProjectSettings};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

/// What a run did, for the log and the tests.
#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub project_files: usize,
    pub review_files: usize,
    pub kept: Vec<String>,
}

/// Moves settings out of `projects.json` and review marks out of `reviews.json` in `state_dir`.
pub fn run(state_dir: &Path, today: &str) -> Report {
    let mut report = Report::default();
    move_project_settings(state_dir, today, &mut report);
    move_review_marks(state_dir, today, &mut report);
    report
}

fn backup(state_dir: &Path, name: &str, today: &str) -> Result<(), String> {
    let from = state_dir.join(name);
    let mut to = state_dir.join(format!("{name}.bak-{today}"));
    let mut n = 1;
    while to.exists() {
        n += 1;
        to = state_dir.join(format!("{name}.bak-{today}-{n}"));
    }
    std::fs::copy(&from, &to)
        .map(|_| ())
        .map_err(|e| format!("{name}: {e}"))
}

fn write_state(file: &Path, value: &serde_json::Value) -> Result<(), String> {
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(value).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, file).map_err(|e| e.to_string())
}

fn move_project_settings(state_dir: &Path, today: &str, report: &mut Report) {
    let file = state_dir.join("projects.json");
    let Some(mut list) = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<serde_json::Value>>(&b).ok())
    else {
        return;
    };
    let has_old = |p: &serde_json::Value| p.get("review").is_some() || p.get("commands").is_some();
    if !list.iter().any(has_old) {
        return;
    }
    if let Err(e) = backup(state_dir, "projects.json", today) {
        report.kept.push(e);
        return;
    }
    for p in list.iter_mut().filter(|p| has_old(p)) {
        let Some(obj) = p.as_object_mut() else { continue };
        let review: ReviewScope = obj
            .get("review")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let commands: Vec<SavedCommand> = obj
            .get("commands")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let settings = ProjectSettings {
            review,
            commands,
            ..Default::default()
        };
        let path = obj.get("path").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let root = Path::new(&path);
        let done = if settings.is_empty() {
            Ok(())
        } else if !root.is_dir() {
            Err(format!("{}: project folder not found", name_of(obj)))
        } else {
            repo_settings::create_project(root, &settings)
                .map(|written| report.project_files += written as usize)
                .map_err(|e| format!("{}: {e}", name_of(obj)))
        };
        match done {
            Ok(()) => {
                obj.remove("review");
                obj.remove("commands");
            }
            Err(e) => report.kept.push(e),
        }
    }
    if let Err(e) = write_state(&file, &serde_json::Value::Array(list)) {
        report.kept.push(format!("projects.json: {e}"));
    }
}

fn name_of(obj: &serde_json::Map<String, serde_json::Value>) -> String {
    obj.get("name").and_then(|v| v.as_str()).unwrap_or("?").to_string()
}

fn move_review_marks(state_dir: &Path, today: &str, report: &mut Report) {
    let file = state_dir.join("reviews.json");
    if !file.exists() {
        return;
    }
    let data: HashMap<String, BTreeMap<String, String>> = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if let Err(e) = backup(state_dir, "reviews.json", today) {
        report.kept.push(e);
        return;
    }
    let mut left = HashMap::new();
    for (worktree, marks) in data {
        let root = Path::new(&worktree);
        // A worktree that is gone has nothing left to review.
        if !root.is_dir() || marks.is_empty() {
            continue;
        }
        // Marks already in the worktree win.
        let moved = repo_settings::update_reviews(root, |files| {
            for (rel, fp) in &marks {
                files.entry(rel.clone()).or_insert_with(|| fp.clone());
            }
        });
        match moved {
            Ok(()) => report.review_files += 1,
            Err(e) => {
                report.kept.push(e);
                left.insert(worktree, marks);
            }
        }
    }
    let done = if left.is_empty() {
        std::fs::remove_file(&file).map_err(|e| e.to_string())
    } else {
        write_state(&file, &serde_json::to_value(left).unwrap())
    };
    if let Err(e) = done {
        report.kept.push(format!("reviews.json: {e}"));
    }
}

/// `YYYY-MM-DD` (UTC) of a Unix time, for backup names.
pub fn date_of(unix_secs: u64) -> String {
    // Civil from days (Howard Hinnant).
    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + (m <= 2) as i64;
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn today() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    date_of(secs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectStore;
    use crate::reviews::{fingerprint, ReviewStore};

    const DAY: &str = "2026-12-10";

    struct Setup {
        _dir: tempfile::TempDir,
        state: std::path::PathBuf,
        with: std::path::PathBuf,
        empty: std::path::PathBuf,
        wt: std::path::PathBuf,
    }

    fn setup() -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let with = dir.path().join("with");
        let empty = dir.path().join("empty");
        let wt = dir.path().join("with-wt");
        for d in [&state, &with, &empty, &wt] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(wt.join("a.rs"), "x").unwrap();
        let projects = serde_json::json!([
            {"id": "p1", "name": "with", "path": with, "worktreeOrder": [with, wt],
             "review": {"mode": "include", "templates": ["dotnet"], "patterns": ["src/"]},
             "commands": [{"name": "Tests", "command": "npm test"}]},
            {"id": "p2", "name": "empty", "path": empty,
             "review": {"mode": "exclude", "templates": [], "patterns": []}},
            {"id": "p3", "name": "gone", "path": dir.path().join("gone"),
             "commands": [{"name": "t", "command": "t"}]}
        ]);
        std::fs::write(state.join("projects.json"), projects.to_string()).unwrap();
        let reviews = serde_json::json!({
            wt.to_string_lossy(): {"a.rs": fingerprint(&wt.join("a.rs")), "../x": "1"},
            dir.path().join("gone-wt").to_string_lossy(): {"b.rs": "1"}
        });
        std::fs::write(state.join("reviews.json"), reviews.to_string()).unwrap();
        Setup {
            _dir: dir,
            state,
            with,
            empty,
            wt,
        }
    }

    #[test]
    fn moves_settings_and_marks_into_the_repositories_once() {
        let s = setup();
        let report = run(&s.state, DAY);
        assert_eq!(report.project_files, 1);
        assert_eq!(report.review_files, 1);
        assert_eq!(report.kept.len(), 1, "{:?}", report.kept);
        assert!(report.kept[0].starts_with("gone:"));

        // Settings are in the repository, without absolute paths.
        let (settings, warn) = repo_settings::load_project(&s.with);
        assert_eq!(warn, None);
        assert_eq!(settings.review.templates, vec!["dotnet"]);
        assert_eq!(settings.commands[0].command, "npm test");
        let base = s.state.parent().unwrap().to_string_lossy().to_string();
        for f in [repo_settings::project_file(&s.with), repo_settings::reviews_file(&s.wt)] {
            let text = std::fs::read_to_string(&f).unwrap();
            assert!(!text.contains(&base), "{text}");
            assert!(text.ends_with("}\n"));
        }
        // A project with only defaults gets no folder.
        assert!(!s.empty.join(".shellharbor").exists());
        // The app state keeps only id, name, path and order; the unreachable project keeps its
        // commands for the next try.
        let state = std::fs::read_to_string(s.state.join("projects.json")).unwrap();
        let list: Vec<serde_json::Value> = serde_json::from_str(&state).unwrap();
        assert!(list[0].get("review").is_none() && list[0].get("commands").is_none());
        assert!(list[0].get("worktreeOrder").is_some());
        assert!(list[1].get("review").is_none());
        assert!(list[2].get("commands").is_some());
        let projects = ProjectStore::load(s.state.join("projects.json")).list();
        assert_eq!(projects[0].commands[0].name, "Tests");

        // Review marks moved, only relative paths; the state file is gone.
        assert!(ReviewStore::default().state(&s.wt.to_string_lossy(), &["a.rs".into()])[0].reviewed);
        let marks = repo_settings::load_reviews(&s.wt).unwrap();
        assert_eq!(marks.files.keys().collect::<Vec<_>>(), vec!["a.rs"]);
        assert!(!s.state.join("reviews.json").exists());

        // Backups.
        assert!(s.state.join(format!("projects.json.bak-{DAY}")).exists());
        assert!(s.state.join(format!("reviews.json.bak-{DAY}")).exists());

        // Idempotent: a second run changes nothing in the repositories.
        let before = std::fs::read_to_string(repo_settings::project_file(&s.with)).unwrap();
        let again = run(&s.state, DAY);
        assert_eq!(again.project_files, 0);
        assert_eq!(again.review_files, 0);
        assert_eq!(
            std::fs::read_to_string(repo_settings::project_file(&s.with)).unwrap(),
            before
        );
        assert!(!s.state.join("reviews.json").exists());
    }

    #[test]
    fn an_existing_project_file_wins() {
        let s = setup();
        std::fs::create_dir(s.with.join(".shellharbor")).unwrap();
        let own = "{\n  \"version\": 1\n}\n";
        std::fs::write(repo_settings::project_file(&s.with), own).unwrap();
        let report = run(&s.state, DAY);
        assert_eq!(report.project_files, 0);
        assert_eq!(
            std::fs::read_to_string(repo_settings::project_file(&s.with)).unwrap(),
            own
        );
        let state = std::fs::read_to_string(s.state.join("projects.json")).unwrap();
        assert!(!state.contains("npm test"));
    }

    #[test]
    fn nothing_to_do_without_old_state() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(run(dir.path(), DAY), Report::default());
        std::fs::write(
            dir.path().join("projects.json"),
            r#"[{"id":"p","name":"n","path":"/x"}]"#,
        )
        .unwrap();
        assert_eq!(run(dir.path(), DAY), Report::default());
        assert_eq!(
            std::fs::read_dir(dir.path()).unwrap().count(),
            1,
            "no backup without a change"
        );
    }

    #[test]
    fn backup_dates() {
        assert_eq!(date_of(0), "1970-01-01");
        assert_eq!(date_of(1_796_860_800), "2026-12-10");
        assert_eq!(date_of(951_782_400), "2000-02-29");
    }
}
