// The user's own OpenAI API key, for the "Codex — your OpenAI API key" row.
// codex.rs hands it to the `codex` child as CODEX_API_KEY, so a turn on that
// row bills the user's OpenAI account per use. The ChatGPT row never sees it.
//
// Same Keychain layout as deepseek_key.rs. Unlike that file there is no
// process-env override: an OPENAI_API_KEY already in the environment must not
// start billing just because the app was launched from that shell. Storing a
// key here (whose prompt says it is billed per use) and picking the row is the
// consent.

use keyring::Entry;

const SERVICE: &str = "LingCodeBaby";
const ACCOUNT: &str = "openai_api_key";

/// What the user sees when the API-key row is chosen with no key anywhere.
pub(crate) const NO_KEY_MESSAGE: &str =
    "Codex (API key) needs your OpenAI API key. Choose LingCodeBaby → Set OpenAI API Key…, paste a key from platform.openai.com, then send again.";

/// The stored key, if any.
pub fn get() -> Option<String> {
    let entry = Entry::new(SERVICE, ACCOUNT).ok()?;
    let raw = entry.get_password().ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
}

/// Save (empty string = delete). Same delete-then-set shape as anthropic_key.
pub fn save(key: &str) -> Result<(), String> {
    let entry = Entry::new(SERVICE, ACCOUNT).map_err(|e| e.to_string())?;
    let trimmed = key.trim();
    if trimmed.is_empty() {
        let _ = entry.delete_credential();
        return Ok(());
    }
    entry.set_password(trimmed).map_err(|e| e.to_string())
}

// ---- Tauri commands ---------------------------------------------------------

#[tauri::command]
pub fn openai_key_present() -> bool {
    get().is_some()
}

#[tauri::command]
pub fn openai_key_save(key: String) -> Result<(), String> {
    save(&key)
}

#[tauri::command]
pub fn openai_key_delete() -> Result<(), String> {
    save("")
}
