//! File tree, file contents and per-file git state for one worktree.

use crate::git::git;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;

pub const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub ignored: bool,
}

/// Directory listing, folders first, `.git` hidden, git-ignored entries marked.
pub fn list_dir(dir: &str) -> Result<Vec<Entry>, String> {
    let mut entries = Vec::new();
    for e in std::fs::read_dir(dir).map_err(|e| format!("{dir}: {e}"))? {
        let Ok(e) = e else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" || name == ".DS_Store" {
            continue;
        }
        let ft = e.file_type().map_err(|e| e.to_string())?;
        let path = e.path();
        // Follow symlinks to decide whether it can be expanded.
        let is_dir = if ft.is_symlink() { path.is_dir() } else { ft.is_dir() };
        entries.push(Entry {
            name,
            path: path.to_string_lossy().into_owned(),
            is_dir,
            is_symlink: ft.is_symlink(),
            ignored: false,
        });
    }
    mark_ignored(dir, &mut entries);
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

fn mark_ignored(dir: &str, entries: &mut [Entry]) {
    if entries.is_empty() {
        return;
    }
    use std::io::Write;
    use std::process::Stdio;
    let Ok(mut child) = crate::git::command()
        .current_dir(dir)
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    let mut input = Vec::new();
    for e in entries.iter() {
        input.extend_from_slice(e.name.as_bytes());
        input.push(0);
    }
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&input);
    }
    let Ok(out) = child.wait_with_output() else { return };
    let ignored: std::collections::HashSet<&[u8]> = out.stdout.split(|&b| b == 0).filter(|s| !s.is_empty()).collect();
    for e in entries.iter_mut() {
        e.ignored = ignored.contains(e.name.as_bytes());
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub binary: bool,
    pub too_large: bool,
    pub size: u64,
    /// Modification time in ms, to detect changes on disk.
    pub mtime: u64,
}

pub fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn read_file(path: &str) -> Result<FileContent, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
    let size = meta.len();
    let mtime = mtime_ms(&meta);
    if size > MAX_FILE_BYTES {
        return Ok(FileContent {
            path: path.into(),
            content: String::new(),
            binary: false,
            too_large: true,
            size,
            mtime,
        });
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let binary = bytes.iter().take(8000).any(|&b| b == 0);
    let content = if binary {
        String::new()
    } else {
        match String::from_utf8(bytes) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
        }
    };
    Ok(FileContent {
        path: path.into(),
        content,
        binary,
        too_large: false,
        size,
        mtime,
    })
}

/// Writes atomically and returns the new mtime.
pub fn write_file(path: &str, content: &str) -> Result<u64, String> {
    let p = Path::new(path);
    let tmp = p.with_file_name(format!(
        ".{}.harbor-save",
        p.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()
    ));
    std::fs::write(&tmp, content).map_err(|e| format!("{path}: {e}"))?;
    if let Ok(meta) = std::fs::metadata(p) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, p).map_err(|e| format!("{path}: {e}"))?;
    Ok(std::fs::metadata(p).map(|m| mtime_ms(&m)).unwrap_or(0))
}

/// Does the file start with the PDF magic `%PDF-`? The preview only hands real PDFs to the
/// web view: the asset protocol sniffs the type from the content, so a `.pdf` holding HTML
/// would otherwise run as a page on the asset origin.
pub fn is_pdf(path: &str) -> bool {
    use std::io::Read;
    let mut head = [0u8; 5];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .is_ok_and(|_| &head == b"%PDF-")
}

pub fn stat_mtime(path: &str) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| mtime_ms(&m))
}

/// Git state per file below `root`, keyed by absolute path. Codes: `M` modified,
/// `A` added, `D` deleted, `R` renamed, `U` conflict, `?` untracked.
pub fn file_status(root: &str) -> Result<HashMap<String, String>, String> {
    let out = git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    Ok(parse_file_status(root, &out))
}

pub fn parse_file_status(root: &str, out: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut parts = out.split('\0');
    while let Some(rec) = parts.next() {
        if rec.len() < 4 {
            continue;
        }
        let (xy, file) = rec.split_at(3);
        let (x, y) = (xy.as_bytes()[0], xy.as_bytes()[1]);
        if x == b'R' || x == b'C' {
            parts.next(); // original path follows
        }
        let code = match (x, y) {
            (b'?', _) => "?",
            (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => "U",
            (b'D', _) | (_, b'D') => "D",
            (b'A', _) => "A",
            (b'R', _) => "R",
            _ => "M",
        };
        map.insert(join_slash(root, file), code.to_string());
    }
    map
}

/// `base/rel` with `/`, the separator the page uses on every platform (git prints `C:/x` on
/// Windows too, and Windows accepts `/`); `Path::join` would put a `\` in between there.
pub fn join_slash(base: &str, rel: &str) -> String {
    if base.is_empty() {
        return rel.to_string();
    }
    format!("{}/{rel}", base.trim_end_matches(['/', '\\']))
}

/// Tracked, untracked and ignored files outside ignored folders, relative to `root`, for quick open.
pub fn all_files(root: &str) -> Result<Vec<String>, String> {
    let out = git(root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"])?;
    let mut files: Vec<String> = out.split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect();
    files.dedup();
    files.extend(crate::git::ignored_files(root));
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_slash_uses_forward_slashes() {
        assert_eq!(join_slash("/r", "a/b.rs"), "/r/a/b.rs");
        assert_eq!(join_slash("/", "a"), "/a");
        assert_eq!(join_slash("C:/r/", "a"), "C:/r/a");
        assert_eq!(join_slash(r"C:\r\", "a"), r"C:\r/a");
        assert_eq!(join_slash("", "a"), "a");
    }

    #[test]
    fn recognises_pdf_by_magic_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, body: &[u8]| {
            let p = dir.path().join(name);
            std::fs::write(&p, body).unwrap();
            p.to_string_lossy().into_owned()
        };
        assert!(is_pdf(&file("a.pdf", b"%PDF-1.7\n...")));
        assert!(!is_pdf(&file("b.pdf", b"<html><script>")));
        assert!(!is_pdf(&file("c.pdf", b"%PD")));
        assert!(!is_pdf(&dir.path().join("missing.pdf").to_string_lossy()));
    }

    #[test]
    fn parses_porcelain_v1() {
        let out = " M src/a.rs\0R  new.rs\0old.rs\0?? x/y.txt\0UU c.rs\0A  b.rs\0";
        let m = parse_file_status("/r", out);
        assert_eq!(m["/r/src/a.rs"], "M");
        assert_eq!(m["/r/new.rs"], "R");
        assert_eq!(m["/r/x/y.txt"], "?");
        assert_eq!(m["/r/c.rs"], "U");
        assert_eq!(m["/r/b.rs"], "A");
        assert!(!m.contains_key("/r/old.rs"));
    }

    #[test]
    fn quick_open_and_search_find_ignored_files_outside_ignored_folders() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path().to_str().unwrap();
        git(r, &["init", "-q"]).unwrap();
        let put = |rel: &str| {
            let p = dir.path().join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "secret=1").unwrap();
        };
        std::fs::write(
            dir.path().join(".gitignore"),
            "target/\nappsettings.json\n.env\n.DS_Store\n",
        )
        .unwrap();
        for rel in ["a.txt", ".env", "api/appsettings.json", "target/out.json", ".DS_Store"] {
            put(rel);
        }
        let mut files = all_files(r).unwrap();
        files.sort();
        assert_eq!(files, vec![".env", ".gitignore", "a.txt", "api/appsettings.json"]);
        let mut hits: Vec<_> = crate::git::search(r, "SECRET", false, false)
            .unwrap()
            .into_iter()
            .map(|h| h.rel)
            .collect();
        hits.sort();
        assert_eq!(hits, vec![".env", "a.txt", "api/appsettings.json"]);
    }

    #[test]
    fn lists_marks_ignored_and_roundtrips_files() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path().to_str().unwrap();
        git(r, &["init", "-q"]).unwrap();
        std::fs::write(dir.path().join(".gitignore"), "target\n").unwrap();
        std::fs::create_dir(dir.path().join("target")).unwrap();
        std::fs::create_dir(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("b.txt"), "hello").unwrap();
        let l = list_dir(r).unwrap();
        let names: Vec<_> = l.iter().map(|e| (e.name.as_str(), e.is_dir, e.ignored)).collect();
        assert_eq!(
            names,
            vec![
                ("src", true, false),
                ("target", true, true),
                (".gitignore", false, false),
                ("b.txt", false, false)
            ]
        );

        let f = dir.path().join("b.txt");
        let f = f.to_str().unwrap();
        write_file(f, "new ä").unwrap();
        let c = read_file(f).unwrap();
        assert_eq!((c.content.as_str(), c.binary), ("new ä", false));
        assert_eq!(all_files(r).unwrap(), vec![".gitignore", "b.txt"]);
    }
}
