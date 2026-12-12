//! The list of open projects, stored as JSON in the state directory (id, name, path and
//! worktree order only). Review scope and saved commands live in the repository, in
//! `.shellharbor/project.json` of the main worktree (see `repo_settings.rs`).

use crate::repo_settings::{self, ProjectSettings};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// A project as the UI sees it: the app-state entry plus its repository settings.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub review: ReviewScope,
    /// Sidebar order of the worktrees (paths); git itself has none. Unknown
    /// worktrees go to the end, stale paths are ignored (see `app/src/lib/order.ts`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub worktree_order: Vec<String>,
    /// Saved commands, started from the command palette in a new terminal.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<SavedCommand>,
    /// Why `.shellharbor/project.json` could not be read (defaults are used meanwhile).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_warning: Option<String>,
}

/// A project's entry in `projects.json`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct StoredProject {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default, rename = "worktreeOrder", skip_serializing_if = "Vec::is_empty")]
    pub worktree_order: Vec<String>,
    /// Unknown keys, kept as they are; e.g. an old `review`/`commands` the migration could not
    /// move yet (see `migration.rs`).
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

impl StoredProject {
    fn with_settings(&self, settings: ProjectSettings, warning: Option<String>) -> Project {
        Project {
            id: self.id.clone(),
            name: self.name.clone(),
            path: self.path.clone(),
            review: settings.review,
            worktree_order: self.worktree_order.clone(),
            commands: settings.commands,
            settings_warning: warning,
        }
    }

    fn project(&self) -> Project {
        let (settings, warning) = repo_settings::load_project(Path::new(&self.path));
        self.with_settings(settings, warning)
    }
}

/// A named shell command of a project, e.g. `Tests` → `npm test`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct SavedCommand {
    pub name: String,
    pub command: String,
}

/// Which changed files need a review. Per project there is one mode: either only
/// files matching the patterns are reviewed (`include`), or everything except them
/// (`exclude`). Patterns come from the chosen templates plus the project's own ones;
/// the matching rules live in the UI (`app/src/lib/review.ts`). No patterns at all
/// means "everything" in both modes.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReviewScope {
    pub mode: ReviewMode,
    /// Ids of review templates (e.g. `dotnet`, `angular`).
    #[serde(default)]
    pub templates: Vec<String>,
    /// Own patterns, e.g. `src/util/` (folder) or `*.csproj`.
    #[serde(default, alias = "folders")]
    pub patterns: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum ReviewMode {
    Include,
    #[default]
    Exclude,
}

pub struct ProjectStore {
    file: PathBuf,
    list: Mutex<Vec<StoredProject>>,
}

impl ProjectStore {
    pub fn load(file: PathBuf) -> Self {
        let list = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        ProjectStore {
            file,
            list: Mutex::new(list),
        }
    }

    /// All projects with their repository settings, read fresh from disk.
    pub fn list(&self) -> Vec<Project> {
        let list = self.list.lock().unwrap().clone();
        list.iter().map(StoredProject::project).collect()
    }

    /// One project with its repository settings, read fresh from disk.
    pub fn get(&self, id: &str) -> Result<Project, String> {
        Ok(self.stored(id)?.project())
    }

    /// Paths of the open projects, without reading their settings.
    pub fn paths(&self) -> Vec<String> {
        self.list.lock().unwrap().iter().map(|p| p.path.clone()).collect()
    }

    fn save(&self, list: &[StoredProject]) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(list).unwrap()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
    }

    fn stored(&self, id: &str) -> Result<StoredProject, String> {
        let list = self.list.lock().unwrap();
        list.iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| "Unknown project".into())
    }

    /// Adds the project rooted at `path` (its main worktree); returns the existing
    /// entry if it is already open.
    pub fn add(&self, path: String) -> Result<Project, String> {
        let mut list = self.list.lock().unwrap();
        if let Some(p) = list.iter().find(|p| p.path == path) {
            return Ok(p.project());
        }
        let name = PathBuf::from(&path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let id = format!("p{ms}-{}", list.len());
        let p = StoredProject {
            id,
            name,
            path,
            worktree_order: Vec::new(),
            rest: Default::default(),
        };
        list.push(p.clone());
        self.save(&list)?;
        Ok(p.project())
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut list = self.list.lock().unwrap();
        list.retain(|p| p.id != id);
        self.save(&list)
    }

    /// Saves the review scope into the project's `.shellharbor/project.json`.
    pub fn set_review_scope(&self, id: &str, mut scope: ReviewScope) -> Result<Project, String> {
        let p = self.stored(id)?;
        for list in [&mut scope.patterns, &mut scope.templates] {
            for f in list.iter_mut() {
                *f = f.trim().to_string();
            }
            list.retain(|f| !f.is_empty());
            list.sort();
            list.dedup();
        }
        let settings = repo_settings::update_project(Path::new(&p.path), |s| s.review = scope)?;
        Ok(p.with_settings(settings, None))
    }

    pub fn reorder(&self, ids: &[String]) -> Result<(), String> {
        let mut list = self.list.lock().unwrap();
        list.sort_by_key(|p| ids.iter().position(|i| *i == p.id).unwrap_or(usize::MAX));
        self.save(&list)
    }

    pub fn set_worktree_order(&self, id: &str, paths: Vec<String>) -> Result<Project, String> {
        let out = {
            let mut list = self.list.lock().unwrap();
            let p = list.iter_mut().find(|p| p.id == id).ok_or("Unknown project")?;
            p.worktree_order = paths;
            let out = p.clone();
            self.save(&list)?;
            out
        };
        Ok(out.project())
    }

    /// Replaces the project's saved commands in `.shellharbor/project.json`; trims them and
    /// drops those without a command. A missing name becomes the command itself.
    pub fn set_commands(&self, id: &str, commands: Vec<SavedCommand>) -> Result<Project, String> {
        let p = self.stored(id)?;
        let commands: Vec<SavedCommand> = commands
            .into_iter()
            .filter_map(|c| {
                let command = c.command.trim().to_string();
                if command.is_empty() {
                    return None;
                }
                let name = c.name.trim();
                let name = if name.is_empty() {
                    command.clone()
                } else {
                    name.to_string()
                };
                Some(SavedCommand { name, command })
            })
            .collect();
        let settings = repo_settings::update_project(Path::new(&p.path), |s| s.commands = commands)?;
        Ok(p.with_settings(settings, None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_dir(dir: &Path, name: &str) -> String {
        let p = dir.join(name);
        std::fs::create_dir_all(&p).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn add_is_idempotent_and_review_scope_goes_into_the_repository() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("state/projects.json");
        let root = project_dir(dir.path(), "A");
        let s = ProjectStore::load(file.clone());
        let a = s.add(root.clone()).unwrap();
        assert_eq!(s.add(root.clone()).unwrap(), a);
        assert_eq!(a.name, "A");
        assert_eq!(ProjectStore::load(file.clone()).list(), vec![a.clone()]);
        // Opening a project writes nothing into it.
        assert!(!Path::new(&root).join(".shellharbor").exists());
        let scope = ReviewScope {
            mode: ReviewMode::Include,
            templates: vec!["dotnet".into(), "dotnet".into()],
            patterns: vec![" src/ ".into(), "src/".into(), "*.csproj".into(), "".into()],
        };
        let p = s.set_review_scope(&a.id, scope).unwrap();
        assert_eq!(p.review.patterns, vec!["*.csproj", "src/"]);
        assert_eq!(p.review.templates, vec!["dotnet"]);
        assert_eq!(
            ProjectStore::load(file.clone()).list()[0].review.mode,
            ReviewMode::Include
        );
        let state = std::fs::read_to_string(&file).unwrap();
        assert!(!state.contains("review") && !state.contains("dotnet"), "{state}");
        let repo = std::fs::read_to_string(repo_settings::project_file(Path::new(&root))).unwrap();
        assert!(repo.contains("\"dotnet\"") && !repo.contains(dir.path().to_string_lossy().as_ref()));
        s.remove(&a.id).unwrap();
        assert!(ProjectStore::load(file).list().is_empty());
    }

    #[test]
    fn order_of_projects_and_worktrees_persists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("projects.json");
        let s = ProjectStore::load(file.clone());
        let a = s.add("/x/A".into()).unwrap();
        let b = s.add("/x/B".into()).unwrap();
        s.reorder(&[b.id.clone(), a.id.clone()]).unwrap();
        s.set_worktree_order(&a.id, vec!["/x/A-wt".into(), "/x/A".into()])
            .unwrap();
        let loaded = ProjectStore::load(file).list();
        assert_eq!(loaded.iter().map(|p| &p.id).collect::<Vec<_>>(), vec![&b.id, &a.id]);
        assert_eq!(loaded[1].worktree_order, vec!["/x/A-wt", "/x/A"]);
        assert!(s.set_worktree_order("nope", vec![]).is_err());
    }

    #[test]
    fn saved_commands_are_cleaned_and_persist_in_the_repository() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("projects.json");
        let root = project_dir(dir.path(), "A");
        let s = ProjectStore::load(file.clone());
        let a = s.add(root.clone()).unwrap();
        let cmd = |name: &str, command: &str| SavedCommand {
            name: name.into(),
            command: command.into(),
        };
        let p = s
            .set_commands(
                &a.id,
                vec![cmd(" Tests ", " npm test "), cmd("", "cargo build"), cmd("empty", "  ")],
            )
            .unwrap();
        let expected = vec![cmd("Tests", "npm test"), cmd("cargo build", "cargo build")];
        assert_eq!(p.commands, expected);
        assert_eq!(ProjectStore::load(file.clone()).list()[0].commands, expected);
        assert!(!std::fs::read_to_string(&file).unwrap().contains("commands"));
        // Edited outside ShellHarbor: the next list reads it.
        let pf = repo_settings::project_file(Path::new(&root));
        let text = std::fs::read_to_string(&pf).unwrap().replace("npm test", "npm t");
        std::fs::write(&pf, text).unwrap();
        assert_eq!(s.list()[0].commands[0].command, "npm t");
        assert!(s.set_commands("nope", vec![]).is_err());
    }

    #[test]
    fn broken_settings_show_a_warning_and_block_saving() {
        let dir = tempfile::tempdir().unwrap();
        let root = project_dir(dir.path(), "A");
        let s = ProjectStore::load(dir.path().join("projects.json"));
        let a = s.add(root.clone()).unwrap();
        let pf = repo_settings::project_file(Path::new(&root));
        std::fs::create_dir_all(pf.parent().unwrap()).unwrap();
        std::fs::write(&pf, "{oops").unwrap();
        let p = &s.list()[0];
        assert_eq!(p.review, ReviewScope::default());
        assert!(p.settings_warning.as_deref().unwrap().contains("not valid JSON"));
        let json = serde_json::to_value(p).unwrap();
        assert!(json.get("settingsWarning").is_some());
        assert!(s.set_commands(&a.id, vec![]).is_err());
        assert_eq!(std::fs::read_to_string(&pf).unwrap(), "{oops");
    }

    #[test]
    fn unknown_keys_of_the_app_state_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("projects.json");
        std::fs::write(
            &file,
            r#"[{"id":"p1","name":"A","path":"/x/A","commands":[{"name":"t","command":"t"}]}]"#,
        )
        .unwrap();
        let s = ProjectStore::load(file.clone());
        s.set_worktree_order("p1", vec!["/x/A".into()]).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("\"commands\"") && text.contains("worktreeOrder"));
    }
}
