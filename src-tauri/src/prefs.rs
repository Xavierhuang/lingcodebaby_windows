// Persistent user preferences (Claude model, sound toggle, appearance), the
// cross-platform stand-in for NSUserDefaults. Stored as JSON in the OS app-config
// directory.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Follow the OS unless the user says otherwise.
fn default_appearance() -> String {
    "system".to_string()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Prefs {
    pub model: String,       // "lingmodel" | "custom" | "default" | "opus" | "opus55" | "sonnet" | "fable52" | "fable51" | "fable" | "haiku" | "deepseek-v4-pro" | "deepseek-v4-flash" | "codex" | "codex-api"
    pub play_sounds: bool,
    /// Custom endpoint state — the API key itself is in the OS Keychain
    /// (endpoint.rs), never in this JSON. Mirrors Mac ClaudeChat.m's
    /// `LCB.customEndpointURL` NSUserDefaults key + `useCustomEndpoint`.
    #[serde(default)]
    pub use_custom_endpoint: bool,
    #[serde(default)]
    pub custom_endpoint_url: String,
    /// Model id sent to the custom endpoint (`--model`); empty = the endpoint's
    /// own default.
    #[serde(default)]
    pub custom_endpoint_model: String,
    /// The endpoint used to override every picker row; it is now its own row
    /// (model "custom"). Set once the one-time move onto that row has run.
    #[serde(default)]
    pub custom_endpoint_row_seen: bool,
    /// Sticky flag set once the user has cleared the first-run onboarding
    /// gate. `false` on a fresh install → gate is shown on launch. Mirrors
    /// LCBOnboarding's "shown once" NSUserDefaults flag.
    #[serde(default)]
    pub onboarding_complete: bool,
    /// "system" (follow the OS) | "light" | "dark". Windows apps are expected to
    /// offer per-app theme control; the Mac app only follows the OS appearance,
    /// so this is deliberately beyond parity.
    #[serde(default = "default_appearance")]
    pub appearance: String,
    /// Remote access: this PC shows up at lingcode.dev/remote for the signed-in
    /// account while the app runs (remote.rs). Off until switched on.
    #[serde(default)]
    pub remote_access: bool,
    /// The id lingcode.dev gave this PC, so it re-registers as the same host.
    #[serde(default)]
    pub remote_host_id: String,
    /// Codex model slug (`codex -m`); empty = whatever Codex itself is set to.
    #[serde(default)]
    pub codex_model: String,
    /// Codex reasoning effort ("low" … "max"); empty = Codex's own setting.
    #[serde(default)]
    pub codex_effort: String,
}

impl Default for Prefs {
    fn default() -> Self {
        // Fresh installs default to LingModel (LingCode account, no personal
        // Claude subscription needed); sounds on. Existing users keep their
        // saved pref in prefs.json.
        Prefs {
            model: "lingmodel".into(),
            play_sounds: true,
            use_custom_endpoint: false,
            custom_endpoint_url: String::new(),
            custom_endpoint_model: String::new(),
            custom_endpoint_row_seen: false,
            onboarding_complete: false,
            appearance: default_appearance(),
            remote_access: false,
            remote_host_id: String::new(),
            codex_model: String::new(),
            codex_effort: String::new(),
        }
    }
}

fn prefs_path() -> PathBuf {
    let mut dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push("com.lingcodebaby.app");
    let _ = std::fs::create_dir_all(&dir);
    dir.push("prefs.json");
    dir
}

#[tauri::command]
pub fn get_prefs() -> Prefs {
    match std::fs::read(prefs_path()) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => Prefs::default(),
    }
}

#[tauri::command]
pub fn set_prefs(prefs: Prefs) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(&prefs).map_err(|e| e.to_string())?;
    std::fs::write(prefs_path(), bytes).map_err(|e| e.to_string())
}
