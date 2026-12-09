//! Which changed files were reviewed, remembered by content: a review stays valid
//! only as long as the file has exactly the content it had when it was confirmed.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// worktree path → file (relative) → content fingerprint at review time.
type Data = HashMap<String, HashMap<String, String>>;

pub struct ReviewStore {
    file: PathBuf,
    data: Mutex<Data>,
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
    pub fn load(file: PathBuf) -> Self {
        let data = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        ReviewStore {
            file,
            data: Mutex::new(data),
        }
    }

    fn save(&self, data: &Data) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(data).unwrap()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
    }

    pub fn state(&self, worktree: &str, rels: &[String]) -> Vec<ReviewState> {
        let data = self.data.lock().unwrap();
        let known = data.get(worktree);
        rels.iter()
            .map(|rel| {
                let reviewed = known
                    .and_then(|m| m.get(rel))
                    .is_some_and(|fp| *fp == fingerprint(&Path::new(worktree).join(rel)));
                ReviewState {
                    rel: rel.clone(),
                    reviewed,
                }
            })
            .collect()
    }

    pub fn mark(&self, worktree: &str, rels: &[String], reviewed: bool) -> Result<(), String> {
        let mut data = self.data.lock().unwrap();
        let map = data.entry(worktree.to_string()).or_default();
        for rel in rels {
            if reviewed {
                map.insert(rel.clone(), fingerprint(&Path::new(worktree).join(rel)));
            } else {
                map.remove(rel);
            }
        }
        // Forget reviews of files that changed since: they can never become valid again
        // except by restoring the exact content, which is not worth keeping them for.
        map.retain(|rel, fp| *fp == fingerprint(&Path::new(worktree).join(rel)));
        if map.is_empty() {
            data.remove(worktree);
        }
        self.save(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_is_tied_to_content_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().join("wt");
        std::fs::create_dir(&wt).unwrap();
        std::fs::write(wt.join("a.rs"), "eins").unwrap();
        let w = wt.to_str().unwrap();
        let file = dir.path().join("reviews.json");
        let s = ReviewStore::load(file.clone());
        let rels = vec!["a.rs".to_string(), "gone.rs".to_string()];

        assert!(s.state(w, &rels).iter().all(|r| !r.reviewed));
        s.mark(w, &rels, true).unwrap();
        assert!(ReviewStore::load(file.clone())
            .state(w, &rels)
            .iter()
            .all(|r| r.reviewed));

        std::fs::write(wt.join("a.rs"), "zwei").unwrap();
        let st = s.state(w, &rels);
        assert!(!st[0].reviewed, "a change invalidates the review");
        assert!(st[1].reviewed, "a deleted file stays reviewed while it stays deleted");

        s.mark(w, &["gone.rs".into()], false).unwrap();
        assert!(!s.state(w, &rels)[1].reviewed);
    }
}
