// Codex chat backend: runs the user's own `codex` CLI (signed in with
// ChatGPT) one turn at a time with `codex exec --json`, and translates its
// JSONL events into the same chat events `claude_send` emits, so the chat
// panel renders a Codex turn exactly like a Claude one.
//
// The Mac app drives `codex app-server` instead (LingCodeBaby/src/
// LCBCodexAdapter.m); this app spawns one CLI process per turn, which is what
// `codex exec` is built for.
//
// Two picker rows run Codex. `codex` is the user's ChatGPT plan and never
// bills an API key: its child gets no API-key env, and a Codex that is itself
// logged in with a key is refused. `codex-api` is the opt-in pay-per-use row:
// the key the user stored (openai_key.rs) goes to the child as CODEX_API_KEY.
// So a turn only spends OpenAI API credit on the row that says it does.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// The picker's model tag for Codex.
pub const TAG: &str = "codex";
/// The picker's model tag for Codex billed to the user's OpenAI API key.
pub const API_TAG: &str = "codex-api";
/// Codex thread ids are stored with this prefix so a chat never hands a
/// Claude session id to Codex, or a Codex one to Claude.
const SESSION_PREFIX: &str = "codex:";

const NOT_INSTALLED: &str = "Codex isn't installed. Install it with `npm install -g @openai/codex` (LingCodeBaby → Codex → Install Codex… does this for you), then send again.";
const NOT_SIGNED_IN: &str = "Codex isn't signed in. Sign in with your ChatGPT account (LingCodeBaby → Codex → Sign in with ChatGPT…), then send again.";
const API_KEY_MODE: &str = "Codex is set up to bill an OpenAI API key, and this row only uses your ChatGPT plan. To pay per use with the key, pick \"Codex — your OpenAI API key\" in the model menu. To use ChatGPT, run `codex logout`, then sign in with ChatGPT (LingCodeBaby → Codex → Sign in with ChatGPT…).";

#[cfg(target_os = "windows")]
const TRIPLES: [(&str, &str); 2] = [
    ("@openai/codex-win32-x64", "x86_64-pc-windows-msvc"),
    ("@openai/codex-win32-arm64", "aarch64-pc-windows-msvc"),
];
#[cfg(target_os = "macos")]
const TRIPLES: [(&str, &str); 2] = [
    ("@openai/codex-darwin-arm64", "aarch64-apple-darwin"),
    ("@openai/codex-darwin-x64", "x86_64-apple-darwin"),
];
#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
const TRIPLES: [(&str, &str); 2] = [
    ("@openai/codex-linux-x64", "x86_64-unknown-linux-musl"),
    ("@openai/codex-linux-arm64", "aarch64-unknown-linux-musl"),
];

const EXE: &str = if cfg!(windows) { "codex.exe" } else { "codex" };

/// Where an npm global install of `@openai/codex` keeps the native binary,
/// under a `node_modules` folder. The `codex.cmd` shim on PATH runs Node,
/// which runs this; we go straight to it, because Windows can't pass our
/// arguments through a .cmd (see chat.rs `resolve_cmd_shim`).
fn npm_native_candidates(node_modules: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (pkg, triple) in TRIPLES {
        let tail = PathBuf::from("vendor").join(triple).join("bin").join(EXE);
        // Nested under the main package (npm's usual layout), then hoisted.
        out.push(node_modules.join("@openai/codex/node_modules").join(pkg).join(&tail));
        out.push(node_modules.join(pkg).join(&tail));
        // Older releases shipped the binary inside the main package.
        out.push(node_modules.join("@openai/codex").join(&tail));
    }
    out
}

fn is_file(p: &Path) -> bool {
    p.is_file()
}

/// The native `codex` executable, or why there isn't one.
pub(crate) fn find_codex() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    for var in ["APPDATA", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            candidates.extend(npm_native_candidates(&PathBuf::from(&base).join("npm").join("node_modules")));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        for root in ["/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules"] {
            candidates.extend(npm_native_candidates(Path::new(root)));
        }
        if let Some(h) = dirs::home_dir() {
            candidates.extend(npm_native_candidates(&h.join(".npm-global/lib/node_modules")));
        }
    }
    if let Some(found) = candidates.into_iter().find(|p| is_file(p)) {
        return Ok(found);
    }
    // A standalone install (GitHub release, winget, Homebrew) puts the real
    // binary on PATH. A bare `codex.cmd` is the npm shim: find its node_modules.
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(EXE);
            if is_file(&p) {
                #[cfg(not(target_os = "windows"))]
                {
                    // On Mac/Linux `codex` on PATH may be the Node launcher
                    // symlink; prefer the native binary beside its package.
                    if let Ok(real) = std::fs::canonicalize(&p) {
                        if let Some(nm) = real.ancestors().find(|a| a.ends_with("node_modules")) {
                            if let Some(found) = npm_native_candidates(nm).into_iter().find(|c| is_file(c)) {
                                return Ok(found);
                            }
                        }
                    }
                }
                return Ok(p);
            }
            #[cfg(target_os = "windows")]
            {
                let shim = dir.join("codex.cmd");
                if shim.is_file() {
                    if let Some(found) = npm_native_candidates(&dir.join("node_modules")).into_iter().find(|c| is_file(c)) {
                        return Ok(found);
                    }
                }
            }
        }
    }
    Err(NOT_INSTALLED.to_string())
}

/// How Codex is signed in, from `codex login status`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Login {
    ChatGpt,
    ApiKey,
    SignedOut,
}

pub(crate) fn parse_login_status(out: &str) -> Login {
    let t = out.to_ascii_lowercase();
    if t.contains("not logged in") {
        Login::SignedOut
    } else if t.contains("chatgpt") {
        Login::ChatGpt
    } else if t.contains("api key") || t.contains("apikey") {
        Login::ApiKey
    } else {
        Login::SignedOut
    }
}

fn hidden(cmd: &mut std::process::Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

async fn login_state(bin: &Path) -> Login {
    let mut cmd = std::process::Command::new(bin);
    cmd.args(["login", "status"]).stdin(Stdio::null());
    hidden(&mut cmd);
    match tokio::process::Command::from(cmd).output().await {
        Ok(o) => {
            let mut s = String::from_utf8_lossy(&o.stdout).to_string();
            s.push_str(&String::from_utf8_lossy(&o.stderr));
            parse_login_status(&s)
        }
        Err(_) => Login::SignedOut,
    }
}

/// The auth env a Codex turn's child gets: `Some` sets the variable, `None`
/// removes it. Pure, so the billing rule is unit-tested.
pub(crate) fn auth_env(
    model: &str,
    stored_key: Option<&str>,
    login: &Login,
) -> Result<Vec<(&'static str, Option<String>)>, String> {
    if model == API_TAG {
        if let Some(key) = stored_key {
            // One auth var only: Codex warns when several are present.
            return Ok(vec![("CODEX_API_KEY", Some(key.to_string())), ("OPENAI_API_KEY", None)]);
        }
        // No stored key, but the user logged Codex itself in with one.
        return match login {
            Login::ApiKey => Ok(vec![("CODEX_API_KEY", None), ("OPENAI_API_KEY", None)]),
            _ => Err(crate::openai_key::NO_KEY_MESSAGE.into()),
        };
    }
    match login {
        Login::ChatGpt => Ok(vec![("CODEX_API_KEY", None), ("OPENAI_API_KEY", None)]),
        Login::ApiKey => Err(API_KEY_MODE.into()),
        Login::SignedOut => Err(NOT_SIGNED_IN.into()),
    }
}

/// For the UI: "ready", "signed_out", "api_key" or "not_installed".
#[tauri::command]
pub async fn codex_status() -> String {
    let Ok(bin) = find_codex() else { return "not_installed".into() };
    match login_state(&bin).await {
        Login::ChatGpt => "ready",
        Login::ApiKey => "api_key",
        Login::SignedOut => "signed_out",
    }
    .into()
}

/// Open a console running `codex login` (ChatGPT sign-in in the browser).
#[tauri::command]
pub fn codex_login() -> Result<String, String> {
    let bin = find_codex()?;
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", bin.to_string_lossy().as_ref(), "login"])
            .spawn()
            .map_err(|e| format!("Could not open a console for codex login: {e}"))?;
        Ok("A console window opened. Sign in with your ChatGPT account there, then come back and chat.".into())
    }
    #[cfg(not(windows))]
    {
        Err(format!("Run `{} login` in a terminal, then send again.", bin.display()))
    }
}

/// Open a console that installs Codex with npm. The menu item's confirm dialog
/// is the consent step; nothing runs before it.
#[tauri::command]
pub fn codex_install() -> Result<String, String> {
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "cmd", "/K", "npm install -g @openai/codex"])
            .spawn()
            .map_err(|e| format!("Could not open a console: {e}"))?;
        Ok("Installing Codex in a console window. When it finishes, choose Sign in with ChatGPT.".into())
    }
    #[cfg(not(windows))]
    {
        Err("Run `npm install -g @openai/codex` in a terminal.".into())
    }
}

/// Turns Codex `exec --json` events into chat events. One per turn.
#[derive(Default)]
pub(crate) struct Translator {
    /// Items already shown, so a command is listed once whether we see its
    /// `item.started`, its `item.completed`, or both.
    shown: HashSet<String>,
    last_message: String,
    /// The most recent stream error, reported if the turn never finishes.
    pub last_error: Option<String>,
    pub finished: bool,
    pub session: Option<String>,
}

fn clip(s: &str) -> String {
    let mut s = s.replace('\n', " ");
    if s.chars().count() > 100 {
        s = s.chars().take(100).collect::<String>();
        s.push('\u{2026}');
    }
    s
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

impl Translator {
    pub fn events(&mut self, v: &Value) -> Vec<Value> {
        let mut out = Vec::new();
        match str_of(v, "type") {
            "thread.started" => {
                let id = str_of(v, "thread_id");
                if !id.is_empty() {
                    let sid = format!("{SESSION_PREFIX}{id}");
                    self.session = Some(sid.clone());
                    out.push(json!({ "kind": "session", "id": sid }));
                }
            }
            t @ ("item.started" | "item.updated" | "item.completed") => {
                let Some(item) = v.get("item") else { return out };
                let id = str_of(item, "id").to_string();
                let done = t == "item.completed";
                match str_of(item, "type") {
                    "agent_message" if done => {
                        let text = str_of(item, "text");
                        if !text.trim().is_empty() {
                            self.last_message = text.to_string();
                            out.push(json!({ "kind": "text", "text": text }));
                        }
                    }
                    "reasoning" if done => {
                        let text = str_of(item, "text");
                        if !text.trim().is_empty() {
                            out.push(json!({ "kind": "thinking", "text": text }));
                        }
                    }
                    "command_execution" => {
                        if self.shown.insert(id) {
                            out.push(json!({ "kind": "tool", "name": "Shell", "detail": clip(str_of(item, "command")) }));
                        }
                    }
                    "file_change" if done => {
                        if self.shown.insert(id) {
                            for ch in item.get("changes").and_then(|c| c.as_array()).into_iter().flatten() {
                                let name = match str_of(ch, "kind") {
                                    "add" => "Created",
                                    "delete" => "Deleted",
                                    _ => "Edited",
                                };
                                out.push(json!({ "kind": "tool", "name": name, "detail": clip(str_of(ch, "path")), "changedFile": str_of(ch, "path") }));
                            }
                        }
                    }
                    "mcp_tool_call" => {
                        if self.shown.insert(id) {
                            let name = format!("{}.{}", str_of(item, "server"), str_of(item, "tool"));
                            out.push(json!({ "kind": "tool", "name": name, "detail": "" }));
                        }
                    }
                    "web_search" => {
                        if self.shown.insert(id) {
                            out.push(json!({ "kind": "tool", "name": "WebSearch", "detail": clip(str_of(item, "query")) }));
                        }
                    }
                    _ => {}
                }
            }
            "turn.completed" => {
                self.finished = true;
                out.push(json!({ "kind": "result", "text": self.last_message, "is_error": false }));
            }
            "turn.failed" => {
                self.finished = true;
                let msg = v
                    .get("error")
                    .map(|e| str_of(e, "message").to_string())
                    .filter(|m| !m.is_empty())
                    .or_else(|| self.last_error.clone())
                    .unwrap_or_else(|| "Codex stopped with an error.".to_string());
                out.push(json!({ "kind": "result", "text": msg, "is_error": true }));
            }
            "error" => {
                let msg = str_of(v, "message");
                if !msg.is_empty() {
                    self.last_error = Some(msg.to_string());
                }
            }
            _ => {}
        }
        out
    }
}

/// The Codex thread to resume, if `resume` is one of ours.
fn codex_thread(resume: Option<&str>) -> Option<&str> {
    resume.and_then(|r| r.strip_prefix(SESSION_PREFIX)).filter(|r| !r.is_empty())
}

/// A model or effort name as Codex spells them (`gpt-6-astra`, `xhigh`);
/// anything else in prefs.json is ignored rather than passed to the CLI.
fn is_plain_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 80 && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
}

fn exec_args(thread: Option<&str>, model: &str, effort: &str) -> Vec<String> {
    let mut a: Vec<String> = vec!["exec".into()];
    if thread.is_some() {
        a.push("resume".into());
    }
    for f in ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"] {
        a.push(f.into());
    }
    // The Settings choice; empty leaves Codex's own config.toml in charge.
    if is_plain_name(model) {
        a.push("-m".into());
        a.push(model.into());
    }
    if is_plain_name(effort) {
        a.push("-c".into());
        a.push(format!("model_reasoning_effort=\"{effort}\""));
    }
    if let Some(t) = thread {
        a.push(t.into());
    }
    // The prompt comes on stdin: no length limit, no quoting problems.
    a.push("-".into());
    a
}

/// One model Codex offers this account, for the Settings picker.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct CodexModel {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub efforts: Vec<String>,
    pub default_effort: String,
}

/// The models `codex debug models` lists for the picker (visibility "list"),
/// in Codex's own order.
pub(crate) fn parse_models(json: &str) -> Vec<CodexModel> {
    let Ok(v) = serde_json::from_str::<Value>(json) else { return Vec::new() };
    let mut rows: Vec<(i64, CodexModel)> = v
        .get("models")
        .and_then(|m| m.as_array())
        .into_iter()
        .flatten()
        .filter(|m| str_of(m, "visibility") == "list" && is_plain_name(str_of(m, "slug")))
        .map(|m| {
            let efforts = m
                .get("supported_reasoning_levels")
                .and_then(|l| l.as_array())
                .into_iter()
                .flatten()
                .filter_map(|l| l.get("effort").and_then(|e| e.as_str()).or_else(|| l.as_str()))
                .filter(|e| is_plain_name(e))
                .map(String::from)
                .collect();
            let slug = str_of(m, "slug").to_string();
            let name = Some(str_of(m, "display_name")).filter(|n| !n.is_empty()).unwrap_or(&slug).to_string();
            let row = CodexModel {
                name,
                description: str_of(m, "description").to_string(),
                efforts,
                default_effort: str_of(m, "default_reasoning_level").to_string(),
                slug,
            };
            (m.get("priority").and_then(|p| p.as_i64()).unwrap_or(i64::MAX), row)
        })
        .collect();
    rows.sort_by_key(|(p, _)| *p);
    rows.into_iter().map(|(_, r)| r).collect()
}

/// The models this PC's Codex offers, for Settings → Codex.
#[tauri::command]
pub async fn codex_models() -> Result<Vec<CodexModel>, String> {
    let bin = find_codex()?;
    let mut cmd = std::process::Command::new(&bin);
    cmd.args(["debug", "models"]).stdin(Stdio::null());
    hidden(&mut cmd);
    let out = tokio::process::Command::from(cmd)
        .output()
        .await
        .map_err(|e| format!("Couldn't run codex: {e}"))?;
    let models = parse_models(&String::from_utf8_lossy(&out.stdout));
    if models.is_empty() {
        return Err("Codex didn't list any models. Update it with `npm install -g @openai/codex`.".into());
    }
    Ok(models)
}

#[tauri::command]
pub async fn codex_send(
    state: tauri::State<'_, crate::chat::ChatState>,
    message: String,
    cwd: String,
    model: Option<String>,
    resume: Option<String>,
    attachments: Option<Vec<String>>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    let bin = find_codex()?;
    let model = model.unwrap_or_else(|| TAG.to_string());
    let stored_key = if model == API_TAG { crate::openai_key::get() } else { None };
    // A stored key authenticates on its own; only ask Codex otherwise.
    let login = if stored_key.is_some() { Login::SignedOut } else { login_state(&bin).await };
    let env = auth_env(&model, stored_key.as_deref(), &login)?;
    // A chat that was talking to Claude has no Codex thread. Say so in the
    // words the chat panel already handles: it carries on in a fresh session
    // seeded with a recap of the conversation.
    if resume.as_deref().is_some_and(|r| !r.is_empty() && !r.starts_with(SESSION_PREFIX)) {
        return Err("No conversation found for Codex in this chat (it was with Claude).".into());
    }
    let thread = codex_thread(resume.as_deref());
    let prompt = crate::chat::prompt_with_attachments(&message, &attachments.unwrap_or_default());

    let prefs = crate::prefs::get_prefs();
    let mut std_cmd = std::process::Command::new(&bin);
    std_cmd
        .args(exec_args(thread, &prefs.codex_model, &prefs.codex_effort))
        .env("CODEX_MANAGED_BY_NPM", "1")
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        match v {
            Some(v) => std_cmd.env(k, v),
            None => std_cmd.env_remove(k),
        };
    }
    hidden(&mut std_cmd);
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("Failed to launch codex: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt.as_bytes())
            .await
            .map_err(|e| format!("Couldn't send the message to codex: {e}"))?;
        drop(stdin);
    }
    let stdout = child.stdout.take().ok_or("No stdout from codex")?;
    let stderr = child.stderr.take();
    {
        let mut guard = state.child.lock().await;
        if let Some(old) = guard.as_mut() {
            let _ = old.start_kill();
        }
        *guard = Some(child);
    }

    let mut tr = Translator::default();
    let mut reader = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
        for e in tr.events(&v) {
            let _ = on_event.send(e);
        }
    }

    let mut stderr_buf = String::new();
    if let Some(se) = stderr {
        let mut lines = BufReader::new(se).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            stderr_buf.push_str(&l);
            stderr_buf.push('\n');
            if stderr_buf.len() > 4000 {
                break;
            }
        }
    }
    let (aborted, exit_code) = {
        let child = state.child.lock().await.take();
        match child {
            Some(mut c) => {
                let code = match tokio::time::timeout(std::time::Duration::from_secs(3), c.wait()).await {
                    Ok(Ok(status)) => status.code(),
                    _ => {
                        let _ = c.start_kill();
                        None
                    }
                };
                (false, code)
            }
            None => (true, None),
        }
    };
    if !tr.finished && !aborted && tr.session.is_some() {
        // Started but never finished: report it the way the panel resumes from.
        let why = tr.last_error.clone().unwrap_or_else(|| stderr_buf.trim().to_string());
        let text = if why.is_empty() {
            "Connection stopped (stream ended early)".to_string()
        } else {
            format!("Connection stopped (stream ended early)\n{why}")
        };
        let _ = on_event.send(json!({ "kind": "result", "text": text, "is_error": true }));
    }
    let _ = on_event.send(json!({ "kind": "done", "stderr": stderr_buf.trim(), "code": exit_code }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(lines: &[&str]) -> (Translator, Vec<Value>) {
        let mut tr = Translator::default();
        let mut out = Vec::new();
        for l in lines {
            out.extend(tr.events(&serde_json::from_str(l).unwrap()));
        }
        (tr, out)
    }

    #[test]
    fn a_turn_becomes_session_steps_and_result() {
        let (tr, ev) = run(&[
            r#"{"type":"thread.started","thread_id":"0199a"}"#,
            r#"{"type":"turn.started"}"#,
            r#"{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"Listing files"}}"#,
            r#"{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","aggregated_output":"","status":"in_progress"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","aggregated_output":"a.txt\n","exit_code":0,"status":"completed"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_2","type":"file_change","changes":[{"path":"b.txt","kind":"add"},{"path":"a.txt","kind":"update"}],"status":"completed"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Done."}}"#,
            r#"{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":5}}"#,
        ]);
        let kinds: Vec<&str> = ev.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["session", "thinking", "tool", "tool", "tool", "text", "result"]);
        assert_eq!(ev[0]["id"], "codex:0199a");
        assert_eq!(ev[2]["detail"], "bash -lc ls"); // shown once, not twice
        assert_eq!(ev[3]["name"], "Created");
        assert_eq!(ev[4]["name"], "Edited");
        assert_eq!(ev[4]["changedFile"], "a.txt");
        assert_eq!(ev[6]["text"], "Done.");
        assert_eq!(ev[6]["is_error"], false);
        assert!(tr.finished);
    }

    #[test]
    fn a_failed_turn_is_an_error_result() {
        let (_, ev) = run(&[
            r#"{"type":"thread.started","thread_id":"t"}"#,
            r#"{"type":"error","message":"Reconnecting... 1/5"}"#,
            r#"{"type":"turn.failed","error":{"message":"usage limit reached"}}"#,
        ]);
        let last = ev.last().unwrap();
        assert_eq!(last["kind"], "result");
        assert_eq!(last["is_error"], true);
        assert_eq!(last["text"], "usage limit reached");
    }

    #[test]
    fn resume_only_takes_codex_threads() {
        assert_eq!(codex_thread(Some("codex:abc")), Some("abc"));
        assert_eq!(codex_thread(Some("9f1e-claude-session")), None);
        assert_eq!(codex_thread(Some("codex:")), None);
        assert_eq!(codex_thread(None), None);
        assert_eq!(exec_args(None, "", ""), ["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-"]);
        assert_eq!(exec_args(Some("abc"), "", "")[..2], ["exec", "resume"]);
        assert_eq!(exec_args(Some("abc"), "", "").last().unwrap(), "-");
    }

    #[test]
    fn the_settings_choice_reaches_the_cli() {
        let a = exec_args(Some("t1"), "gpt-6-astra", "xhigh");
        assert_eq!(a, ["exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
                       "-m", "gpt-6-astra", "-c", "model_reasoning_effort=\"xhigh\"", "t1", "-"]);
        // A hand-edited prefs.json can't smuggle arguments in.
        let b = exec_args(None, "x --yolo", "high; rm");
        assert!(!b.iter().any(|s| s == "-m" || s == "-c"));
    }

    #[test]
    fn the_catalog_becomes_picker_rows() {
        let json = r#"{"models":[
          {"slug":"gpt-5.6-sol","display_name":"GPT-5.6-Sol","description":"Fast","default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}],"visibility":"list","priority":3},
          {"slug":"gpt-reserve","display_name":"GPT-Reserve","visibility":"hide","priority":2},
          {"slug":"gpt-6-astra","display_name":"GPT-6-Astra","description":"Frontier","default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low"},{"effort":"max"}],"visibility":"list","priority":1}]}"#;
        let m = parse_models(json);
        assert_eq!(m.iter().map(|r| r.slug.as_str()).collect::<Vec<_>>(), ["gpt-6-astra", "gpt-5.6-sol"]);
        assert_eq!(m[0].efforts, ["low", "max"]);
        assert_eq!(m[0].name, "GPT-6-Astra");
        assert!(parse_models("not json").is_empty());
    }

    #[test]
    fn the_chatgpt_row_never_bills_a_key() {
        let env = auth_env(TAG, None, &Login::ChatGpt).unwrap();
        assert_eq!(env, vec![("CODEX_API_KEY", None), ("OPENAI_API_KEY", None)]);
        assert_eq!(auth_env(TAG, None, &Login::ApiKey).unwrap_err(), API_KEY_MODE);
        assert_eq!(auth_env(TAG, None, &Login::SignedOut).unwrap_err(), NOT_SIGNED_IN);
    }

    #[test]
    fn the_api_row_uses_the_stored_key() {
        let env = auth_env(API_TAG, Some("sk-test"), &Login::SignedOut).unwrap();
        assert_eq!(env, vec![("CODEX_API_KEY", Some("sk-test".into())), ("OPENAI_API_KEY", None)]);
        // Codex's own API-key login also works; ChatGPT alone does not.
        assert!(auth_env(API_TAG, None, &Login::ApiKey).is_ok());
        assert_eq!(auth_env(API_TAG, None, &Login::ChatGpt).unwrap_err(), crate::openai_key::NO_KEY_MESSAGE);
    }

    #[test]
    fn login_status_wording() {
        assert_eq!(parse_login_status("Logged in using ChatGPT\n"), Login::ChatGpt);
        assert_eq!(parse_login_status("Logged in using an API key - sk-ab***"), Login::ApiKey);
        assert_eq!(parse_login_status("Not logged in"), Login::SignedOut);
    }

    #[test]
    fn npm_layouts_are_searched() {
        let c = npm_native_candidates(Path::new("/nm"));
        let (pkg, triple) = TRIPLES[0];
        assert!(c.contains(&Path::new("/nm/@openai/codex/node_modules").join(pkg).join("vendor").join(triple).join("bin").join(EXE)));
    }
}
