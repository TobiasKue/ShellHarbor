//! Which changed files were reviewed, remembered by content: a review stays valid
//! only as long as the file has exactly the content it had when it was confirmed.
//! Stored per worktree in `<worktree>/.shellharbor/reviews.json` (see `repo_settings.rs`).

use crate::repo_settings;
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;

/// Serialises read-modify-write of the review files.
#[derive(Default)]
pub struct ReviewStore {
    lock: Mutex<()>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewState {
    pub rel: String,
    pub reviewed: bool,
}

/// FNV-1a 64 over the file bytes; stable across Rust versions, unlike `DefaultHasher`.
pub fn fingerprint(path: &Path) -> String {
    match std::fs::read(path) {
        Ok(bytes) => {
            let mut h: u64 = 0xcbf29ce484222325;
            for b in bytes {
                h ^= b as u64;
                h = h.wrapping_mul(0x100000001b3);
            }
            format!("{h:016x}")
        }
        Err(_) => "deleted".into(),
    }
}

impl ReviewStore {
    /// Review state of the files; a missing or broken file means "nothing reviewed".
    pub fn state(&self, worktree: &str, rels: &[String]) -> Vec<ReviewState> {
        let root = Path::new(worktree);
        let known = repo_settings::load_reviews(root).unwrap_or_default().files;
        rels.iter()
            .map(|rel| ReviewState {
                rel: rel.clone(),
                reviewed: known.get(rel).is_some_and(|fp| *fp == fingerprint(&root.join(rel))),
            })
            .collect()
    }

    pub fn mark(&self, worktree: &str, rels: &[String], reviewed: bool) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap();
        let root = Path::new(worktree);
        repo_settings::update_reviews(root, |map| {
            for rel in rels {
                if reviewed {
                    map.insert(rel.clone(), fingerprint(&root.join(rel)));
                } else {
                    map.remove(rel);
                }
            }
            // Forget reviews of files that changed since: they can never become valid again
            // except by restoring the exact content, which is not worth keeping them for.
            map.retain(|rel, fp| *fp == fingerprint(&root.join(rel)));
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_is_tied_to_content_and_persists_in_the_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().join("wt");
        std::fs::create_dir(&wt).unwrap();
        std::fs::write(wt.join("a.rs"), "eins").unwrap();
        let w = wt.to_str().unwrap();
        let s = ReviewStore::default();
        let rels = vec!["a.rs".to_string(), "gone.rs".to_string()];

        assert!(s.state(w, &rels).iter().all(|r| !r.reviewed));
        s.mark(w, &rels, true).unwrap();
        assert!(ReviewStore::default().state(w, &rels).iter().all(|r| r.reviewed));
        let text = std::fs::read_to_string(wt.join(".shellharbor/reviews.json")).unwrap();
        assert!(text.contains("\"a.rs\"") && !text.contains(dir.path().to_string_lossy().as_ref()));

        std::fs::write(wt.join("a.rs"), "zwei").unwrap();
        let st = s.state(w, &rels);
        assert!(!st[0].reviewed, "a change invalidates the review");
        assert!(st[1].reviewed, "a deleted file stays reviewed while it stays deleted");

        s.mark(w, &["gone.rs".into()], false).unwrap();
        assert!(!s.state(w, &rels)[1].reviewed);
    }

    #[test]
    fn nothing_is_written_until_something_is_reviewed() {
        let dir = tempfile::tempdir().unwrap();
        let w = dir.path().to_str().unwrap();
        ReviewStore::default().mark(w, &["a.rs".into()], false).unwrap();
        assert!(!dir.path().join(".shellharbor").exists());
    }
}
