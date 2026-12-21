//! Keep a bounded, in-memory baseline for one agent turn per window.
//! Tool calls are hints about which files to inspect, never rollback data.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{State, WebviewWindow};

const FILE_LIMIT: usize = 512 * 1024;
const TOTAL_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct Reviews(Mutex<HashMap<String, Turn>>);

struct Turn {
    id: String,
    root: PathBuf,
    originals: HashMap<PathBuf, String>,
    changes: HashMap<String, Change>,
}

struct Change {
    path: PathBuf,
    before: String,
    after_hash: [u8; 32],
}

#[derive(Serialize)]
pub struct Item {
    id: String,
    file: String,
    diff: String,
}

fn read_text(path: &Path, root: &Path, limit: usize) -> Option<String> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file()
        || meta.len() > limit as u64
        || !path.starts_with(root)
        || path.canonicalize().ok()? != path
    {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(limit as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= limit && !text.contains('\0')).then_some(text)
}

impl Turn {
    fn start(folder: &Path) -> Result<Self, String> {
        let root = folder.canonicalize().map_err(|e| e.to_string())?;
        let mut originals = HashMap::new();
        let mut remaining = TOTAL_LIMIT;
        for name in crate::fsops::index_files(&root, 10_000)?.files {
            let path = root.join(&name);
            if let Some(text) = read_text(&path, &root, FILE_LIMIT.min(remaining)) {
                remaining -= text.len();
                originals.insert(path, text);
            }
            if remaining == 0 {
                break;
            }
        }
        Ok(Self {
            id: uuid::Uuid::new_v4().to_string(),
            root,
            originals,
            changes: HashMap::new(),
        })
    }

    fn finish(&mut self, files: Vec<String>) -> Vec<Item> {
        let mut items = Vec::new();
        for file in files {
            if items.len() == 64 {
                break;
            }
            let requested = self.root.join(&file);
            if !requested.symlink_metadata().is_ok_and(|m| m.is_file()) {
                continue;
            }
            let Ok(path) = requested.canonicalize() else {
                continue;
            };
            let Some(before) = self.originals.remove(&path) else {
                continue;
            };
            let Some(after) = read_text(&path, &self.root, FILE_LIMIT) else {
                continue;
            };
            if before == after {
                continue;
            }
            let diff = similar::TextDiff::configure()
                .timeout(Duration::from_millis(75))
                .diff_lines(&before, &after)
                .unified_diff()
                .context_radius(2)
                .to_string();
            let mut preview = diff.lines().take(300).collect::<Vec<_>>().join("\n");
            if preview.len() > 32_768 || diff.lines().nth(300).is_some() {
                preview = preview.chars().take(32_768).collect();
                preview.push_str("\n… Open the file to see more.");
            }
            // Use the actual project-relative path for the editor's draft check,
            // even when an agent reports a path with redundant components.
            let Ok(relative) = path.strip_prefix(&self.root) else {
                continue;
            };
            let file = relative.to_string_lossy().replace('\\', "/");
            let id = uuid::Uuid::new_v4().to_string();
            self.changes.insert(
                id.clone(),
                Change {
                    path,
                    before,
                    after_hash: Sha256::digest(after.as_bytes()).into(),
                },
            );
            items.push(Item {
                id,
                file,
                diff: preview,
            });
        }
        self.originals.clear();
        items
    }

    fn resolve(&mut self, id: &str, undo: bool) -> Result<(), String> {
        let change = self
            .changes
            .get(id)
            .ok_or("This review is no longer active.")?;
        if undo {
            let path = &change.path;
            let check = || -> Result<(), String> {
                let text = read_text(path, &self.root, FILE_LIMIT)
                    .ok_or("The file moved or is unavailable.")?;
                let current: [u8; 32] = Sha256::digest(text.as_bytes()).into();
                if current != change.after_hash {
                    return Err(
                        "The file changed after this edit. Your newer changes were left intact."
                            .into(),
                    );
                }
                Ok(())
            };
            check()?;
            let permissions = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
            if permissions.readonly() {
                return Err("This file is read-only.".into());
            }
            let parent = path.parent().ok_or("Invalid file path.")?;
            let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
            staged
                .write_all(change.before.as_bytes())
                .map_err(|e| e.to_string())?;
            staged
                .as_file()
                .set_permissions(permissions)
                .map_err(|e| e.to_string())?;
            staged.as_file().sync_all().map_err(|e| e.to_string())?;
            check()?;
            staged.persist(path).map_err(|e| e.error.to_string())?;
        }
        self.changes.remove(id);
        Ok(())
    }
}

impl Reviews {
    pub fn clear(&self, label: &str) {
        if let Ok(mut turns) = self.0.lock() {
            turns.remove(label);
        }
    }
}

#[tauri::command]
pub async fn review_begin(
    window: WebviewWindow,
    state: State<'_, Reviews>,
    folder: String,
) -> Result<String, String> {
    let turn = tauri::async_runtime::spawn_blocking(move || Turn::start(Path::new(&folder)))
        .await
        .map_err(|e| e.to_string())??;
    let id = turn.id.clone();
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(window.label().to_owned(), turn);
    Ok(id)
}

#[tauri::command]
pub async fn review_finish(
    window: WebviewWindow,
    state: State<'_, Reviews>,
    turn: String,
    files: Vec<String>,
) -> Result<Vec<Item>, String> {
    let mut snapshot = {
        let mut turns = state.0.lock().map_err(|e| e.to_string())?;
        let Some(active) = turns.get_mut(window.label()).filter(|t| t.id == turn) else {
            return Ok(vec![]);
        };
        Turn {
            id: turn.clone(),
            root: active.root.clone(),
            originals: std::mem::take(&mut active.originals),
            changes: HashMap::new(),
        }
    };
    let (items, changes) =
        tauri::async_runtime::spawn_blocking(move || (snapshot.finish(files), snapshot.changes))
            .await
            .map_err(|e| e.to_string())?;
    let mut turns = state.0.lock().map_err(|e| e.to_string())?;
    let Some(active) = turns.get_mut(window.label()).filter(|t| t.id == turn) else {
        return Ok(vec![]);
    };
    active.changes = changes;
    Ok(items)
}

#[tauri::command]
pub fn review_resolve(
    window: WebviewWindow,
    state: State<'_, Reviews>,
    id: String,
    undo: bool,
) -> Result<(), String> {
    let mut turns = state.0.lock().map_err(|e| e.to_string())?;
    turns
        .get_mut(window.label())
        .ok_or("No active review.")?
        .resolve(&id, undo)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_reported_changes_are_reviewable_and_undo_restores_exact_bytes() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        let path = dir.path().join("src").join("code.ts");
        let old = "\u{feff}hello\r\nworld\r\n";
        fs::write(&path, old).unwrap();
        fs::write(dir.path().join("other"), "one").unwrap();
        let mut turn = Turn::start(dir.path()).unwrap();
        fs::write(&path, "new").unwrap();
        fs::write(dir.path().join("other"), "two").unwrap();
        let items = turn.finish(vec![
            "src/code.ts".into(),
            path.to_string_lossy().into_owned(),
        ]);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].file, "src/code.ts");
        assert!(items[0].diff.contains("+new"));
        turn.resolve(&items[0].id, true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), old);
        assert!(turn.resolve(&items[0].id, true).is_err());
        assert_eq!(fs::read_to_string(dir.path().join("other")).unwrap(), "two");
    }

    #[test]
    fn keep_and_stale_undo_never_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a");
        fs::write(&path, "before").unwrap();
        let mut turn = Turn::start(dir.path()).unwrap();
        fs::write(&path, "agent").unwrap();
        let item = turn.finish(vec!["a".into()]).remove(0);
        fs::write(&path, "mine").unwrap();
        assert!(turn.resolve(&item.id, true).is_err());
        turn.resolve(&item.id, false).unwrap();
        assert!(turn.resolve(&item.id, true).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "mine");
    }

    #[test]
    fn skip_new_hidden_unchanged_binary_deleted_and_outside_files() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        for name in ["deleted", ".env", "same"] {
            fs::write(dir.path().join(name), "x").unwrap();
        }
        fs::write(dir.path().join("binary"), [0, 1]).unwrap();
        let mut turn = Turn::start(dir.path()).unwrap();
        fs::remove_file(dir.path().join("deleted")).unwrap();
        for name in ["binary", ".env", "new"] {
            fs::write(dir.path().join(name), "y").unwrap();
        }
        let mut names: Vec<_> = ["deleted", ".env", "same", "binary", "new"]
            .map(String::from)
            .into();
        names.push(outside.path().display().to_string());
        assert!(turn.finish(names).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn refuse_link_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("code");
        let target = dir.path().join("another");
        fs::write(&file, "old").unwrap();
        let mut turn = Turn::start(dir.path()).unwrap();
        fs::write(&file, "agent").unwrap();
        let item = turn.finish(vec!["code".into()]).remove(0);
        fs::write(&target, "agent").unwrap();
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(&target, &file).unwrap();
        assert!(turn.resolve(&item.id, true).is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "agent");
    }
}
