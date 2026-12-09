//! The list of open projects, stored as JSON in the state directory.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub review: ReviewScope,
    /// Sidebar order of the worktrees (paths); git itself has none. Unknown
    /// worktrees go to the end, stale paths are ignored (see `app/src/lib/order.ts`).
    #[serde(default, rename = "worktreeOrder", skip_serializing_if = "Vec::is_empty")]
    pub worktree_order: Vec<String>,
    /// Saved commands, started from the command palette in a new terminal.
    /// Kept here in the app state, not in the repository.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<SavedCommand>,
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
    list: Mutex<Vec<Project>>,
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

    pub fn list(&self) -> Vec<Project> {
        self.list.lock().unwrap().clone()
    }

    fn save(&self, list: &[Project]) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(list).unwrap()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
    }

    /// Adds the project rooted at `path` (its main worktree); returns the existing
    /// entry if it is already open.
    pub fn add(&self, path: String) -> Result<Project, String> {
        let mut list = self.list.lock().unwrap();
        if let Some(p) = list.iter().find(|p| p.path == path) {
            return Ok(p.clone());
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
        let p = Project {
            id,
            name,
            path,
            review: ReviewScope::default(),
            worktree_order: Vec::new(),
            commands: Vec::new(),
        };
        list.push(p.clone());
        self.save(&list)?;
        Ok(p)
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut list = self.list.lock().unwrap();
        list.retain(|p| p.id != id);
        self.save(&list)
    }

    pub fn set_review_scope(&self, id: &str, mut scope: ReviewScope) -> Result<Project, String> {
        let mut list = self.list.lock().unwrap();
        let p = list.iter_mut().find(|p| p.id == id).ok_or("Unknown project")?;
        for list in [&mut scope.patterns, &mut scope.templates] {
            for f in list.iter_mut() {
                *f = f.trim().to_string();
            }
            list.retain(|f| !f.is_empty());
            list.sort();
            list.dedup();
        }
        p.review = scope;
        let out = p.clone();
        self.save(&list)?;
        Ok(out)
    }

    pub fn reorder(&self, ids: &[String]) -> Result<(), String> {
        let mut list = self.list.lock().unwrap();
        list.sort_by_key(|p| ids.iter().position(|i| *i == p.id).unwrap_or(usize::MAX));
        self.save(&list)
    }

    pub fn set_worktree_order(&self, id: &str, paths: Vec<String>) -> Result<Project, String> {
        let mut list = self.list.lock().unwrap();
        let p = list.iter_mut().find(|p| p.id == id).ok_or("Unknown project")?;
        p.worktree_order = paths;
        let out = p.clone();
        self.save(&list)?;
        Ok(out)
    }

    /// Replaces the project's saved commands; trims them and drops those without a command.
    /// A missing name becomes the command itself.
    pub fn set_commands(&self, id: &str, commands: Vec<SavedCommand>) -> Result<Project, String> {
        let mut list = self.list.lock().unwrap();
        let p = list.iter_mut().find(|p| p.id == id).ok_or("Unknown project")?;
        p.commands = commands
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
        let out = p.clone();
        self.save(&list)?;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_is_idempotent_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("projects.json");
        let s = ProjectStore::load(file.clone());
        let a = s.add("/x/A".into()).unwrap();
        assert_eq!(s.add("/x/A".into()).unwrap(), a);
        assert_eq!(a.name, "A");
        assert_eq!(ProjectStore::load(file.clone()).list(), vec![a.clone()]);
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
    fn saved_commands_are_cleaned_and_persist() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("projects.json");
        let s = ProjectStore::load(file.clone());
        let a = s.add("/x/A".into()).unwrap();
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
        // Projects without commands keep the old file shape.
        s.set_commands(&a.id, vec![]).unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains("commands"));
        assert!(s.set_commands("nope", vec![]).is_err());
    }
}
