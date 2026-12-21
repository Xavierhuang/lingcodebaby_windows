// Per-project chat transcript + attachment storage under `<project>/.lingcode/`.
// Windows mirror of the history layer in ClaudeChat.m (ensureLingcodeDirForRoot:,
// saveHistory, loadHistoryForRoot:, attachImagePNG:).
//
// WHY A BABY-SPECIFIC FILE: the Mac IDE, LingCodeBaby and LingCodeEngine can all
// have the SAME project folder open. Sharing `.lingcode/chat.json` meant one
// transcript with last-writer-wins, both apps restoring the same session id and
// running `claude --resume <same id>` against one CLI session, and "New
// conversation" in one app deleting the other's transcript. Baby takes its own
// file; the legacy shared one is adopted ONCE (messages only, never the session
// id) so upgrading doesn't look like data loss.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const TRANSCRIPT_FILE: &str = "chat-baby.json";
const LEGACY_SHARED_FILE: &str = "chat.json";

/// `.lingcode` lives INSIDE the user's repo and holds the transcript and every
/// pasted attachment — conversations routinely carry credentials, file contents
/// and error output, so a `git add -A` would commit all of it. Drop the same
/// ignore file the Mac app writes: everything local except project.json, which
/// must stay committable or a collaborator's clone can't resolve the same
/// backend. Written once; never clobbers a user edit.
pub fn ensure_lingcode_dir(root: &str) -> PathBuf {
    let dir = Path::new(root).join(".lingcode");
    let _ = std::fs::create_dir_all(&dir);
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        let _ = std::fs::write(
            &ignore,
            "# Keep only the project identity in git; everything else here is local.\n\
             *\n!.gitignore\n!project.json\n",
        );
    }
    dir
}

fn transcript_path(root: &str) -> PathBuf {
    ensure_lingcode_dir(root).join(TRANSCRIPT_FILE)
}

/// Load this folder's saved conversation. Returns the stored document
/// (`{session, model, messages}`) or `null` when there is nothing saved.
///
/// Falls back once to the legacy shared `chat.json`, carrying the messages
/// across but deliberately NOT the session id — otherwise this app and the Mac
/// IDE would both `claude --resume` the same session. The first save writes to
/// our own file and the two diverge from there.
#[tauri::command]
pub fn history_load(folder: String) -> Value {
    let read = |p: PathBuf| -> Option<Value> {
        std::fs::read(p)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .filter(Value::is_object)
    };

    if let Some(doc) = read(transcript_path(&folder)) {
        return doc;
    }
    match read(ensure_lingcode_dir(&folder).join(LEGACY_SHARED_FILE)) {
        Some(mut doc) => {
            if let Some(obj) = doc.as_object_mut() {
                obj.remove("session");
                obj.remove("sessions");
                obj.insert("adopted_legacy".into(), json!(true));
            }
            doc
        }
        None => Value::Null,
    }
}

/// Persist the display transcript plus the opaque CLI session id for `--resume`.
#[tauri::command]
pub fn history_save(folder: String, doc: Value) -> Result<(), String> {
    let path = transcript_path(&folder);
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

/// Delete ONLY our saved transcript for this folder. The Mac app used to remove
/// the shared `chat.json` here, which meant starting a new conversation in Baby
/// also wiped the IDE's transcript for the same folder — don't repeat that.
#[tauri::command]
pub fn history_clear(folder: String) -> Result<(), String> {
    let path = transcript_path(&folder);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Decode standard base64 (no whitespace tolerance beyond `\n`/`\r`). Kept local
/// so pasting a screenshot doesn't pull in a crate.
fn base64_decode(input: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for &c in input.as_bytes() {
        if c == b'\n' || c == b'\r' || c == b'=' {
            continue;
        }
        let v = val(c)? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// Convert Word documents locally and pass only a text path to the agent.
#[tauri::command]
pub async fn attach_save(
    folder: String,
    data_base64: String,
    ext: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || save_attachment(&folder, &data_base64, &ext))
        .await
        .map_err(|e| e.to_string())?
}

fn save_attachment(folder: &str, data: &str, ext: &str) -> Result<String, String> {
    let ext = ext.trim_start_matches('.').to_ascii_lowercase();
    if ext.is_empty() || ext.len() > 16 || !ext.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err("Invalid attachment extension.".into());
    }
    if data.len() > 20 * 1024 * 1024 {
        return Err("Attachments must be 15 MiB or smaller.".into());
    }
    let bytes = base64_decode(data).ok_or("Attachment data was not valid base64.")?;
    if bytes.is_empty() {
        return Err("Attachment was empty.".into());
    }
    let (bytes, ext) = if ext == "docx" {
        (
            crate::document::word_text(&bytes)?.into_bytes(),
            "txt".to_string(),
        )
    } else {
        (bytes, ext)
    };
    let dir = ensure_lingcode_dir(folder).join("attachments");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("pasted-{}.{}", uuid::Uuid::new_v4(), ext));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().replace('\\', "/"))
}

/// Drop a queued attachment: removes the chip's backing file. Best-effort — a
/// missing file is not an error (the user may have deleted it themselves).
#[tauri::command]
pub fn attach_remove(path: String) -> Result<(), String> {
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn word_attachment_saves_only_the_extracted_text() {
        // Deflated word/document.xml with one paragraph, "Review &amp; approve".
        let data = "UEsDBBQAAAAIADGKlF1Gpm1jQgAAAF8AAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK7GzKbdKyk+pBNEFIKIIRJTYBaWWZaaWK6gl5hZYKyQWFBTll6Xa6INkQGQRmCwAkxDd+khGAgBQSwECFAMUAAAACAAxipRdRqZtY0IAAABfAAAAEQAAAAAAAAAAAAAAgAEAAAAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAEAAQA/AAAAcQAAAAAA";
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().to_str().unwrap();
        let saved = save_attachment(root, data, ".DOCX").unwrap();
        assert!(saved.ends_with(".txt"));
        assert_eq!(
            std::fs::read_to_string(&saved).unwrap(),
            "Review & approve\n"
        );
        let attachments = workspace.path().join(".lingcode/attachments");
        assert_eq!(attachments.read_dir().unwrap().count(), 1);
        attach_remove(saved).unwrap();
        assert_eq!(attachments.read_dir().unwrap().count(), 0);
    }

    #[test]
    fn rejected_inputs_leave_no_attachment_files() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().to_str().unwrap();
        assert!(save_attachment(root, "ZXJyb3I=", "docx").is_err());
        assert!(save_attachment(root, "ZXJyb3I=", "../txt").is_err());
        assert!(save_attachment(root, "", "png").is_err());
        assert!(!workspace.path().join(".lingcode/attachments").exists());
    }
}
