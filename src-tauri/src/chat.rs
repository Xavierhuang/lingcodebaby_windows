// Claude chat backend: drives the `claude` CLI as a subprocess with
// --output-format stream-json, parses the newline-delimited JSON event stream,
// and forwards semantic events to the frontend over a Tauri Channel. Mirrors
// ClaudeChat.m. One turn in flight at a time; abort kills the child.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::Mutex;

pub struct ChatState {
    pub child: Mutex<Option<Child>>,
}

impl Default for ChatState {
    fn default() -> Self {
        ChatState { child: Mutex::new(None) }
    }
}

/// Model tag that routes the chat through the LingModel managed proxy (the
/// user's LingCode account) instead of their personal Claude subscription.
const LINGMODEL_TAG: &str = "lingmodel";
/// Upstream model id handed to the `claude` CLI when routing to LingModel.
/// Mirrors the main app's bridge.mjs `lingModelUpstream()`. Internal subprocess
/// arg only — never shown to the user (branding: surface "LingModel" only). The
/// server proxy can rewrite the real upstream, so this is effectively a family tag.
/// Also used by quinny.rs as `QUINNY_MODEL` so the bundled Quinny CLI routes
/// through the same proxy.
pub(crate) const LINGMODEL_UPSTREAM: &str = "kimi-k2.7";

const SYSTEM_PROMPT: &str = "You are embedded in a minimal IDE. Make focused changes to files in the working directory and briefly explain what you did.\n\nWhen you need the user to make a real decision or resolve an ambiguity, ask a multiple-choice question instead of guessing. To do that, reply with ONLY a fenced code block labeled ask_user containing JSON, and nothing else in that turn:\n```ask_user\n{\"question\": \"Which database should I use?\", \"options\": [\"SQLite\", \"Postgres\"]}\n```\n\nThe IDE renders each option as a clickable button and sends the user's choice back as the next message. The user may also type a custom answer. Use this only for genuine decisions — don't over-ask.\n\nTo keep token cost low, read, search, and list files by running shell commands through the Bash tool rather than the native Read, Grep, and Glob tools: use `cat`/`head` to read a file, `grep`/`rg` to search, and `ls`/`find` to list. Still use the native Edit/Write tools for changes.\n\nThe IDE's Run app button starts the user's app. A web page (index.html) shows in its preview; anything else (a Windows .exe, TouchDesigner, a script, a server) runs from `.lingcode/run.json` in the project: {\"command\": \"<what to run, from the project folder, in cmd.exe>\", \"label\": \"<short name>\"}. When the user asks to run their app and it is not a web page, write that file with the right command and tell them to press Run app, instead of saying you can't press buttons.";

/// Appended to the system prompt when signed in, so the agent knows a LingCode
/// Cloud managed backend is wired into this workspace (see
/// fsops::scaffold_cloud_backend) and reaches for it instead of localStorage.
/// Verbatim short hint from the full app's LingCodeCloudMCPSetup.signedInHint;
/// the long capability detail is fetched live via describe_backend so it can't
/// go stale here.
const CLOUD_BACKEND_HINT: &str = "\n\nA LingCode Cloud managed backend (Postgres + auth + file storage + email + serverless functions + full-stack hosting) is available to this project via the `lingcode-cloud` MCP tools — call `describe_backend` to learn its current capabilities and limits BEFORE designing any data/auth/backend feature (don't guess, and don't reach for localStorage or tell the user to run an external server). If the app needs persistence or accounts, call `provision_backend` then `apply_migration`. The data API supports batch insert, upsert (ON CONFLICT), and `rpc()` for JOIN/aggregate/full-text reads — confirm specifics via `describe_backend`.";

/// Appended to the system prompt when the bundled Quinny CLI is available so
/// the agent knows it can reach for it. Verbatim from ClaudeChat.m:1327-1348.
const QUINNY_HINT: &str = "\n\nQuinny — an executable specification language, BUNDLED with this app and always on your PATH (also $QUINNY_BIN); just run `quinny …` via bash, no install needed. It VERIFIES code against acceptance criteria — it does NOT write the code for you (you write the code; you're better at it than a decomposing pipeline). Reach for it when a task has real correctness-critical LOGIC: pricing, cart/checkout math, business rules, state machines, validation, auth, parsing, calculations — the parts where a silent bug is expensive. Do NOT use it for UI/layout/styling, static pages, simple scripts, or one-off edits — it can't gate those and adds no value.\nWhen it fits:\n1. `quinny scaffold \"<what to build>\" -o <dir>` — drafts a `.qn` contract scoped to the verifiable logic, plus a module stub. (The user can describe it in plain English; scaffold writes the acceptance criteria for them.)\n2. Implement the module — write the real code.\n3. `quinny verify <contract>.qn <dir>` — runs the criteria against your code and reports per-criterion PASS/FAIL. Keep fixing until all gating (test) criteria pass.\n4. To lock it in, `quinny verify … --emit <name>_contract_test.py` and commit the .qn + suite so it re-runs deterministically in CI with no model.\nQuick reference: `quinny --help`. Rationale: agents write plausible code that 'looks done' but misses edge cases; verify makes 'is it correct?' an objective command, and the contract keeps catching regressions after you move on. (`quinny build`/`gen` code generation is experimental — prefer writing the code yourself.)";

/// Where npm hides the real binary relative to a shim directory: an npm global
/// install drops `claude.cmd` in `%APPDATA%\npm` and the actual executable under
/// that folder's `node_modules`.
#[cfg(target_os = "windows")]
const NPM_NESTED_EXE: &str = "node_modules/@anthropic-ai/claude-code/bin/claude.exe";

/// Read an npm `.cmd` shim and recover the real executable it calls.
///
/// A `.cmd` shim CANNOT be spawned with our arguments. Since the fix for
/// CVE-2024-24576 ("BatBadBut"), Rust's `std::process::Command` refuses to run a
/// `.bat`/`.cmd` whose arguments it cannot safely escape for `cmd.exe`, failing
/// with `InvalidInput` — surfaced to the user as the bare, unactionable "batch
/// file arguments are invalid". Our `--append-system-prompt` argument is a long
/// multi-line string containing newlines, backticks and `%`, so it can never be
/// escaped and the spawn ALWAYS fails. Resolving past the shim to the real
/// `.exe` sidesteps `cmd.exe` entirely.
///
/// The shim's payload line looks like:
///   `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*`
#[cfg(target_os = "windows")]
fn resolve_cmd_shim(shim: &std::path::Path) -> Option<PathBuf> {
    let dir = shim.parent()?;
    let text = std::fs::read_to_string(shim).ok()?;
    for line in text.lines() {
        // Skip every line that isn't the quoted payload — `?` here would abandon
        // the whole search on the shim's first `@ECHO off`.
        let Some(rest) = line.trim().strip_prefix('"') else {
            continue;
        };
        let quoted = rest.split('"').next().unwrap_or("");
        if quoted.is_empty() {
            continue;
        }
        // `%dp0%` / `%~dp0` already end in a separator, so the shim's own
        // separator leaves a doubled one — trim both.
        let rel = quoted.replace("%~dp0", "").replace("%dp0%", "");
        let rel = rel.trim_start_matches(['\\', '/']);
        let candidate = dir.join(rel);
        if is_native_exe(&candidate) {
            return Some(candidate);
        }
    }
    // Shim didn't parse (npm changed its template?) — try the conventional
    // layout directly before giving up.
    let conventional = dir.join(NPM_NESTED_EXE);
    is_native_exe(&conventional).then_some(conventional)
}

/// A file we can spawn with arbitrary arguments. On Windows that means a real
/// PE image, never a `.cmd`/`.bat` shim (see `resolve_cmd_shim`).
fn is_native_exe(path: &std::path::Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        return path
            .extension()
            .map(|e| e.eq_ignore_ascii_case("exe"))
            .unwrap_or(false);
    }
    #[cfg(not(target_os = "windows"))]
    true
}

/// Locate a `claude` executable. Returns a spawnable native binary or an
/// actionable error — never a batch shim.
/// Resolve the CLI to run, preferring a copy this build shipped
/// (`claude_bin::bundled_exe`) over anything installed on the machine. The
/// bundled copy is a known version that ships with the app; a host install is
/// still honoured when no bundled copy exists (Linux/mac builds, or a broken
/// install). Login state is unaffected by the choice: Claude Code keeps it in
/// ~/.claude, not beside the binary.
pub(crate) fn find_claude_with(bundled: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(b) = bundled {
        if is_native_exe(&b) {
            return Ok(b);
        }
    }
    let home = dirs::home_dir();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(h) = &home {
        #[cfg(target_os = "windows")]
        {
            candidates.push(h.join(".local/bin/claude.exe"));
            candidates.push(h.join(".claude/local/claude.exe"));
            // npm global installs: the shim is on PATH, the real exe is not.
            candidates.push(h.join(".claude/local").join(NPM_NESTED_EXE));
            for var in ["APPDATA", "LOCALAPPDATA"] {
                if let Ok(base) = std::env::var(var) {
                    candidates.push(PathBuf::from(&base).join("npm").join(NPM_NESTED_EXE));
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            for rel in [
                ".claude/local/claude",
                ".local/bin/claude",
                ".npm-global/bin/claude",
                ".bun/bin/claude",
                ".volta/bin/claude",
            ] {
                candidates.push(h.join(rel));
            }
            candidates.push(PathBuf::from("/opt/homebrew/bin/claude"));
            candidates.push(PathBuf::from("/usr/local/bin/claude"));
            candidates.push(PathBuf::from("/usr/bin/claude"));
        }
    }
    for c in candidates {
        if is_native_exe(&c) {
            return Ok(c);
        }
    }

    // Fall back to PATH resolution.
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
    let mut shim_seen: Option<PathBuf> = None;
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(exe);
            if is_native_exe(&p) {
                return Ok(p);
            }
            #[cfg(target_os = "windows")]
            {
                let cmd = dir.join("claude.cmd");
                if cmd.is_file() {
                    if let Some(real) = resolve_cmd_shim(&cmd) {
                        return Ok(real);
                    }
                    shim_seen.get_or_insert(cmd);
                }
            }
        }
    }

    // A shim on PATH means Claude Code IS installed and logged in — the problem
    // is purely that we cannot hand a batch file our arguments. Say that, rather
    // than claiming it isn't installed and sending the user to re-run
    // `claude login` (which would not help).
    if let Some(shim) = shim_seen {
        return Err(format!(
            "Found {} but not the executable it wraps, and Windows can't pass \
             arguments through a .cmd shim. Reinstall with `npm install -g \
             @anthropic-ai/claude-code` so the bundled claude.exe is present.",
            shim.display()
        ));
    }
    if cfg!(windows) {
        // Windows installers ship the CLI; reaching here means the install is
        // incomplete, not that the user forgot a download.
        return Err("Could not find the `claude` CLI. This build includes it, so reinstall LingCodeBaby — or install Claude Code yourself and sign in with `claude login`.".into());
    }
    Err("Could not find the `claude` CLI. Install Claude Code and sign in with `claude login`.".into())
}

#[cfg(test)]
mod bundled_tests {
    use super::*;
    use crate::claude_bin::EXE;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lcb-bundled-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A fresh Windows install has no host `claude`; the shipped copy must win
    /// before any home-dir or PATH probing, or the user is back to downloading.
    #[test]
    fn a_shipped_bundled_copy_wins_over_every_host_lookup() {
        let dir = scratch("present");
        let exe = dir.join(EXE);
        std::fs::write(&exe, b"MZ").unwrap();
        assert_eq!(find_claude_with(Some(exe.clone())), Ok(exe));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A bundled path that does not exist (Linux builds, or a damaged install)
    /// must behave exactly like having no bundled copy at all.
    #[test]
    fn a_missing_bundled_copy_falls_through_to_the_host_lookup() {
        let ghost = scratch("missing").join(EXE);
        assert_eq!(find_claude_with(Some(ghost)), find_claude_with(None));
    }
}

#[cfg(all(test, target_os = "windows"))]
mod shim_tests {
    use super::resolve_cmd_shim;

    /// The npm shim template, verbatim. Parsing it is what stands between the
    /// user and "batch file arguments are invalid".
    #[test]
    fn resolves_the_npm_shim_to_the_real_exe() {
        let dir = std::env::temp_dir().join(format!("lcb-shim-{}", std::process::id()));
        let nested = dir.join("node_modules/@anthropic-ai/claude-code/bin");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("claude.exe"), b"MZ").unwrap();
        let shim = dir.join("claude.cmd");
        std::fs::write(
            &shim,
            "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\n\
             SETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n",
        )
        .unwrap();

        let resolved = resolve_cmd_shim(&shim).expect("shim should resolve");
        assert_eq!(resolved, nested.join("claude.exe"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Diagnostic for "batch file arguments are invalid" reports: prints what
    /// this machine actually resolves to. Ignored by default since the answer is
    /// environment-specific. Run with:
    ///   cargo test resolves_on_this_machine -- --ignored --nocapture
    #[test]
    #[ignore]
    fn resolves_on_this_machine() {
        match super::find_claude_with(None) {
            Ok(p) => {
                println!("resolved: {}", p.display());
                assert!(super::is_native_exe(&p), "must be a spawnable .exe, not a shim");
            }
            Err(e) => println!("not resolved: {e}"),
        }
    }

    /// A shim pointing at nothing must fail cleanly, so the caller can explain
    /// itself instead of returning a phantom path that fails at spawn time.
    #[test]
    fn unresolvable_shim_returns_none() {
        let dir = std::env::temp_dir().join(format!("lcb-shim-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("claude.cmd");
        std::fs::write(&shim, "@ECHO off\r\n\"%dp0%\\nope\\claude.exe\" %*\r\n").unwrap();
        assert!(resolve_cmd_shim(&shim).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Extract a short one-line detail from a tool_use input object.
fn tool_detail(input: &Value) -> String {
    for key in ["command", "file_path", "path", "pattern", "url", "query", "prompt", "description"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            let mut s = s.replace('\n', " ");
            if s.len() > 100 {
                s.truncate(100);
                s.push('\u{2026}');
            }
            return s;
        }
    }
    String::new()
}

/// Normalize an AskUserQuestion option (string or object) into a label string.
fn option_label(opt: &Value) -> Option<String> {
    if let Some(s) = opt.as_str() {
        return Some(s.to_string());
    }
    for key in ["label", "text", "title", "value", "name", "option"] {
        if let Some(s) = opt.get(key).and_then(|v| v.as_str()) {
            return Some(s.to_string());
        }
    }
    None
}

/// Parse an `ask_user` fenced JSON block out of free text. Returns (question, options).
fn parse_ask_user(text: &str) -> Option<(String, Vec<String>)> {
    let start = text.find("```ask_user")?;
    let after = &text[start + "```ask_user".len()..];
    let end = after.find("```")?;
    let body = after[..end].trim();
    let v: Value = serde_json::from_str(body).ok()?;
    let question = v.get("question")?.as_str()?.to_string();
    let options: Vec<String> = v
        .get("options")?
        .as_array()?
        .iter()
        .filter_map(option_label)
        .collect();
    if options.is_empty() {
        return None;
    }
    Some((question, options))
}

/// Map a picker alias to the id the CLI expects. Only the Fable rows differ —
/// the menu shows the friendly family name while `--model` needs the concrete
/// id. Mirrors LCBClaudeAdapter.m:307-308.
fn cli_model_id(alias: &str) -> &str {
    match alias {
        "fable" => "claude-fable-5",
        "fable52" => "claude-fable-5-2",
        "fable51" => "claude-fable-5-1",
        "opus55" => "claude-opus-5-5",
        other => other,
    }
}

/// Model availability has two gates and only one is public: the model can
/// exist while the user's installed CLI does not know it yet. Fable 5.2 needs
/// Claude Code >= 2.1.321 (bundled since LingCodeBaby 1.6.0). Fable 5.1 needs
/// Claude Code >= 2.1.251 (`claude_code_version_too_old`); Opus 5.5 needs
/// >= 2.1.280 (older CLIs answer `unrecognized_model`). Either way the turn
/// comes back empty with the reason only on stderr, so lead with what to do.
fn cli_too_old_hint(model: &str, stderr: &str, bundled: bool) -> Option<&'static str> {
    let gated = stderr.contains("claude_code_version_too_old")
        || (stderr.contains("unrecognized_model") && stderr.contains(cli_model_id(model)));
    if !gated {
        return None;
    }
    if bundled {
        // `claude update` cannot touch the shipped copy; the CLI moves with the app.
        return Some(match model {
            "fable52" => "Fable 5.2 needs Claude Code 2.1.321 or newer. Update LingCodeBaby (Help → Check for Updates), then send again — or pick Fable 5.1 meanwhile.",
            "fable51" => "Fable 5.1 needs Claude Code 2.1.251 or newer. Update LingCodeBaby (Help → Check for Updates), then send again — or pick Fable 5, which has no version floor.",
            "opus55" => "Opus 5.5 needs Claude Code 2.1.280 or newer. Update LingCodeBaby (Help → Check for Updates), then send again — or pick Opus, which uses whatever the bundled CLI supports.",
            _ => "This model needs a newer Claude Code CLI. Update LingCodeBaby (Help → Check for Updates), then send again.",
        });
    }
    Some(match model {
        "fable52" => "Fable 5.2 needs Claude Code 2.1.321 or newer. Run `claude update` (or reinstall from Help → Welcome), then send again — or pick Fable 5.1 meanwhile.",
        "fable51" => "Fable 5.1 needs Claude Code 2.1.251 or newer. Run `claude update` (or reinstall from Help → Welcome), then send again — or pick Fable 5, which has no version floor.",
        "opus55" => "Opus 5.5 needs Claude Code 2.1.280 or newer. Run `claude update` (or reinstall from Help → Welcome), then send again — or pick Opus, which uses whatever your CLI supports.",
        _ => "This model needs a newer Claude Code CLI. Run `claude update`, then send again.",
    })
}

/// Anthropic answers `403 Request not allowed` when it refuses the caller
/// outright — usually an unsupported country/region (or a VPN exiting there),
/// sometimes a blocked account. Only meaningful on the direct-Anthropic route
/// (Default/Opus/Sonnet… via `claude login` or a personal key); LingModel goes
/// through the LingCode proxy and is the way around it.
fn anthropic_refused_hint(text: &str, direct_anthropic: bool) -> Option<&'static str> {
    if direct_anthropic && text.contains("403") && text.contains("Request not allowed") {
        Some("Anthropic refused this request — usually a region or account restriction, not a problem with LingCodeBaby. Switch the model to LingModel (uses your LingCode account), or turn off / change your VPN, then send again.")
    } else {
        None
    }
}

/// Whether the CLI at `bin` accepts `--include-partial-messages`, read from its
/// `--help` once per path per launch. A CLI that can't be asked (timeout,
/// spawn error) is treated as not supporting it: the turn then runs without
/// streaming rather than failing on an unknown option.
async fn supports_partial_messages(bin: &std::path::Path) -> bool {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static CACHE: OnceLock<std::sync::Mutex<HashMap<PathBuf, bool>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(&known) = cache.lock().unwrap().get(bin) {
        return known;
    }
    let mut std_cmd = std::process::Command::new(bin);
    std_cmd.arg("--help").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std_cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    let supported = match tokio::time::timeout(std::time::Duration::from_secs(15), cmd.output()).await {
        Ok(Ok(out)) => help_lists_partial_messages(&String::from_utf8_lossy(&out.stdout)),
        _ => false,
    };
    cache.lock().unwrap().insert(bin.to_path_buf(), supported);
    supported
}

fn help_lists_partial_messages(help: &str) -> bool {
    help.contains("--include-partial-messages")
}

/// The text of a top-level `text_delta` stream event, if that is what `v` is.
/// Subagent (Task) streams carry a `parent_tool_use_id` and are skipped: their
/// prose is not the reply.
fn text_delta(v: &Value) -> Option<&str> {
    if v.get("parent_tool_use_id").map_or(false, |p| !p.is_null()) {
        return None;
    }
    let ev = v.get("event")?;
    if ev.get("type")?.as_str()? != "content_block_delta" {
        return None;
    }
    let delta = ev.get("delta")?;
    if delta.get("type")?.as_str()? != "text_delta" {
        return None;
    }
    delta.get("text")?.as_str().filter(|t| !t.is_empty())
}

#[cfg(test)]
mod stream_end_tests {
    use super::stream_ended_early;

    #[test]
    fn only_a_started_unfinished_unstopped_turn_counts_as_dropped() {
        assert!(stream_ended_early(false, false, false, "sess"));
        assert!(!stream_ended_early(true, false, false, "sess"), "had a result");
        assert!(!stream_ended_early(false, true, false, "sess"), "paused on a question");
        assert!(!stream_ended_early(false, false, true, "sess"), "user pressed Stop");
        assert!(!stream_ended_early(false, false, false, ""), "never started");
    }
}

#[cfg(test)]
mod delta_tests {
    use super::*;

    #[test]
    fn picks_top_level_text_deltas_only() {
        let text = json!({"type":"stream_event","parent_tool_use_id":null,
            "event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}});
        assert_eq!(text_delta(&text), Some("Hel"));
        let thinking = json!({"type":"stream_event",
            "event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}});
        assert_eq!(text_delta(&thinking), None);
        let tool_json = json!({"type":"stream_event",
            "event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{"}}});
        assert_eq!(text_delta(&tool_json), None);
        let sub = json!({"type":"stream_event","parent_tool_use_id":"toolu_1",
            "event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}});
        assert_eq!(text_delta(&sub), None);
        let start = json!({"type":"stream_event","event":{"type":"message_start"}});
        assert_eq!(text_delta(&start), None);
    }

    #[test]
    fn partial_messages_support_is_read_from_help() {
        let new = "  --include-partial-messages            Include partial message chunks as they\n";
        assert!(help_lists_partial_messages(new));
        let old = "  --output-format <format>  Output format\n  --verbose  Override verbose mode\n";
        assert!(!help_lists_partial_messages(old));
    }

    /// A path that can't run is "unsupported", not an error: the turn goes
    /// ahead without streaming and find_claude's own error surfaces as before.
    #[tokio::test]
    async fn an_unrunnable_cli_is_treated_as_unsupported() {
        let ghost = std::env::temp_dir().join("lcb-no-such-claude-binary");
        assert!(!supports_partial_messages(&ghost).await);
    }
}

#[cfg(test)]
mod model_tests {
    use super::*;

    #[test]
    fn fable_aliases_map_to_concrete_ids() {
        assert_eq!(cli_model_id("fable"), "claude-fable-5");
        assert_eq!(cli_model_id("fable51"), "claude-fable-5-1");
        assert_eq!(cli_model_id("fable52"), "claude-fable-5-2");
        assert_eq!(cli_model_id("claude-opus-5-6"), "claude-opus-5-6");
        assert_eq!(cli_model_id("claude-sonnet-5-6"), "claude-sonnet-5-6");
        assert_eq!(cli_model_id("opus55"), "claude-opus-5-5");
        assert_eq!(cli_model_id("opus"), "opus");
        assert_eq!(cli_model_id("deepseek-v4-pro"), "deepseek-v4-pro");
    }

    #[test]
    fn too_old_hint_only_on_the_gate_errors() {
        assert!(cli_too_old_hint("fable51", "API Error: 400 claude_code_version_too_old", false).is_some());
        assert!(cli_too_old_hint("opus", "claude_code_version_too_old", false).unwrap().contains("claude update"));
        // Opus 5.5 on Claude Code 2.1.258: rejected as unrecognized, not as too old.
        let unrec = r#"[claude-code:unrecognized_model] {"model":"claude-opus-5-5"}"#;
        assert!(cli_too_old_hint("opus55", unrec, false).unwrap().contains("2.1.280"));
        // An unrecognized DIFFERENT model is not this gate.
        assert!(cli_too_old_hint("opus55", r#"[claude-code:unrecognized_model] {"model":"deepseek-v4-pro"}"#, false).is_none());
        assert!(cli_too_old_hint("fable51", "something else", false).is_none());
        assert!(cli_too_old_hint("fable52", "claude_code_version_too_old", true).unwrap().contains("2.1.321"));
    }

    #[test]
    fn refused_hint_only_on_direct_anthropic_403() {
        let err = "Failed to authenticate. API Error: 403 Request not allowed";
        assert!(anthropic_refused_hint(err, true).unwrap().contains("LingModel"));
        assert!(anthropic_refused_hint(err, false).is_none());
        assert!(anthropic_refused_hint("API Error: 403 Your request was blocked.", true).is_none());
        assert!(anthropic_refused_hint("API Error: 401 Invalid bearer token", true).is_none());
    }

    /// With the shipped CLI, `claude update` is the wrong advice: it cannot
    /// replace a binary inside the install directory. Point at the app update.
    #[test]
    fn too_old_hint_points_bundled_users_at_the_app_update() {
        let hint = cli_too_old_hint("opus55", "claude_code_version_too_old", true).unwrap();
        assert!(hint.contains("Update LingCodeBaby"));
        assert!(!hint.contains("claude update"));
        assert!(cli_too_old_hint("opus55", "something else", true).is_none());
    }
}

/// Fold queued attachment paths into the prompt. The agent reads them with its
/// own Read tool rather than us inlining bytes, so a 5 MB screenshot costs one
/// tool call instead of a giant prompt. Verbatim wording from
/// LCBClaudeAdapter.m:275-280 so both platforms behave identically.
pub(crate) fn prompt_with_attachments(base: &str, attachments: &[String]) -> String {
    if attachments.is_empty() {
        return base.to_string();
    }
    let mut prompt = if base.trim().is_empty() {
        "Please look at the attached file(s).".to_string()
    } else {
        base.to_string()
    };
    prompt.push_str("\n\n[The user attached these file(s) — use your Read tool to view them:]\n");
    for path in attachments {
        prompt.push_str(path);
        prompt.push('\n');
    }
    prompt
}

/// A turn whose session started but never reached a `result` line, and that
/// was neither stopped by the user nor paused on a question. A CLI that fails
/// before its first line (bad flag, missing auth) has no session and is left to
/// the stderr path.
fn stream_ended_early(saw_result: bool, interrupted: bool, aborted: bool, session: &str) -> bool {
    !saw_result && !interrupted && !aborted && !session.is_empty()
}

#[tauri::command]
pub async fn claude_send(
    app: tauri::AppHandle,
    state: tauri::State<'_, ChatState>,
    message: String,
    cwd: String,
    model: String,
    resume: Option<String>,
    attachments: Option<Vec<String>>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    let bundled = crate::claude_bin::bundled_exe(&app);
    let bin = find_claude_with(bundled.clone())?;
    let using_bundled = bundled.as_deref() == Some(bin.as_path());
    // The shipped CLI is pinned new enough; a user-installed one may predate
    // the flag, and an unknown option would fail the whole turn.
    let stream_partial = using_bundled || supports_partial_messages(&bin).await;
    let message = prompt_with_attachments(&message, &attachments.unwrap_or_default());

    // When signed in, wire the LingCode Cloud backend into this workspace's
    // .mcp.json and hand the agent the token via the environment (kept out of
    // the on-disk config). The same account token also powers LingModel below.
    let cloud_token = crate::deploy::deploy_get_saved_token();
    if cloud_token.is_some() {
        // Idempotent refresh; the folder-open path owns the one-time note, so
        // the "newly wired" answer is not interesting here.
        let _ = crate::fsops::scaffold_cloud_backend(&cwd);
    }
    // Locate the bundled Quinny CLI once so we can (a) advertise it in the
    // system prompt, (b) prepend its dir to $PATH for the child, and
    // (c) point $QUINNY_BIN at it. Silent no-op when the frozen binary
    // isn't shipped yet — the hint is suppressed so we don't lie to the agent.
    let quinny_dir = crate::quinny::bundled_dir(&app);
    let mut system_prompt = SYSTEM_PROMPT.to_string();
    if cloud_token.is_some() {
        system_prompt.push_str(CLOUD_BACKEND_HINT);
        system_prompt.push_str("\n\n");
        system_prompt.push_str(&crate::desktop_ai::guidance());
    }
    if quinny_dir.is_some() {
        system_prompt.push_str(QUINNY_HINT);
    }

    // Build a std Command (so we can set Windows creation flags), then convert
    // to a tokio Command for async stdout streaming.
    let mut std_cmd = std::process::Command::new(&bin);
    if using_bundled {
        // The shipped copy sits under the install directory and cannot replace
        // itself; Claude Code's self-updater would only log failures. Newer
        // CLIs arrive with LingCodeBaby updates (CLAUDE_SDK_VERSION in release.yml).
        std_cmd.env("DISABLE_AUTOUPDATER", "1");
    }
    std_cmd
        .arg("-p")
        .arg(&message)
        .arg("--output-format")
        .arg("stream-json")
        .arg("--verbose")
        .arg("--permission-mode")
        .arg("bypassPermissions")
        .arg("--disallowedTools")
        .arg("AskUserQuestion")
        // Only load the opened project's config, NOT the user's global ~/.claude
        // (personal skills/plugins/SessionStart hooks) — otherwise a prompt like
        // "make X" can trip a global skill instead of running the task. Auth is
        // unaffected.
        .arg("--setting-sources")
        .arg("project,local")
        .arg("--append-system-prompt")
        .arg(&system_prompt);
    if stream_partial {
        // Token-level `stream_event` lines alongside the whole messages, so the
        // reply can be drawn as it is written. Without it the reply still
        // arrives, just all at once.
        std_cmd.arg("--include-partial-messages");
    }
    if let Some(tok) = &cloud_token {
        // Expanded into the ${LINGCODE_CLOUD_TOKEN} .mcp.json header by the CLI.
        std_cmd.env("LINGCODE_CLOUD_TOKEN", tok);
    }
    // Make the bundled Quinny CLI available to the agent: prepend its dir to
    // PATH and point $QUINNY_BIN at it. Mirrors ClaudeChat.m:1445-1452.
    if let Some(dir) = quinny_dir.as_ref() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let existing = std::env::var("PATH").unwrap_or_default();
        std_cmd.env("PATH", format!("{}{}{}", dir.display(), sep, existing));
        std_cmd.env("QUINNY_BIN", dir.join(if cfg!(windows) { "quinny.exe" } else { "quinny" }));
    }
    // Endpoint routing priority (highest wins). Mirrors ClaudeChat.m:1462-1482.
    //   1. Custom endpoint row (BYO URL + x-api-key).
    //   2. A DeepSeek row (DeepSeek's Anthropic-compatible endpoint + DeepSeek key).
    //   3. LingModel proxy (LingCode account bearer).
    //   4. Personal Anthropic API key from Keychain (env fallback for signed-out).
    //   5. Claude subscription (env unchanged — CLI uses `claude login`).
    let mut direct_anthropic = false;
    if model == crate::endpoint::TAG {
        let prefs = crate::prefs::get_prefs();
        if !crate::endpoint::is_active() {
            return Err("The custom endpoint is off. Turn it on in LingCodeBaby → Custom Endpoint…, or pick another model.".to_string());
        }
        let key = crate::endpoint::get_key()
            .ok_or_else(|| "Custom endpoint enabled but key is missing.".to_string())?;
        std_cmd.env("ANTHROPIC_BASE_URL", &prefs.custom_endpoint_url);
        std_cmd.env("ANTHROPIC_API_KEY", &key);
        std_cmd.env_remove("ANTHROPIC_AUTH_TOKEN");
        // No model set: the CLI's own default, which suits Anthropic itself.
        if !prefs.custom_endpoint_model.is_empty() {
            std_cmd.arg("--model").arg(&prefs.custom_endpoint_model);
        }
    } else if crate::deepseek_key::is_deepseek_model(&model) {
        // DeepSeek row: same CLI, DeepSeek's endpoint, the user's DeepSeek key
        // as the bearer. Mirrors LCBDeepSeek.m applyRouteForModel.
        let key = crate::deepseek_key::get()
            .ok_or_else(|| crate::deepseek_key::NO_KEY_MESSAGE.to_string())?;
        std_cmd.arg("--model").arg(&model);
        std_cmd.env("ANTHROPIC_BASE_URL", crate::deepseek_key::BASE_URL);
        std_cmd.env("ANTHROPIC_AUTH_TOKEN", key);
        // An installed Anthropic key would otherwise reach DeepSeek as x-api-key.
        std_cmd.env_remove("ANTHROPIC_API_KEY");
    } else if model == LINGMODEL_TAG {
        // LingModel: route the same `claude` CLI at the LingCode proxy using the
        // user's LingCode account token, and hand the engine the upstream model.
        std_cmd.arg("--model").arg(LINGMODEL_UPSTREAM);
        std_cmd.env("ANTHROPIC_BASE_URL", crate::deploy::lingmodel_anthropic_base_url());
        match cloud_token.as_ref() {
            Some(tok) => {
                std_cmd.env("ANTHROPIC_AUTH_TOKEN", tok);
            }
            // Backstop — the frontend gate normally guarantees a token first.
            None => return Err("Sign in to LingCode to use LingModel.".to_string()),
        }
        // Never leak the user's real Anthropic key to the proxy.
        std_cmd.env_remove("ANTHROPIC_API_KEY");
        // The bundled Quinny CLI inherits these (agent → bash → quinny) and
        // uses the Bearer token; tell it which model to request through the
        // proxy. Mirrors ClaudeChat.m:1476.
        if quinny_dir.is_some() {
            std_cmd.env("QUINNY_MODEL", LINGMODEL_UPSTREAM);
        }
    } else {
        direct_anthropic = true;
        // Subscription path (`claude login`) — no env overrides — BUT if the
        // user has pasted a personal Anthropic key, hand it to the CLI so
        // signed-out users can still chat + run `quinny gen`. Env-set key
        // wins over `claude login` in the Anthropic SDK precedence.
        if let Some(k) = crate::anthropic_key::get() {
            std_cmd.env("ANTHROPIC_API_KEY", k);
        }
        if model != "default" {
            std_cmd.arg("--model").arg(cli_model_id(&model));
        }
    }
    if let Some(sid) = resume.as_ref().filter(|s| !s.is_empty()) {
        std_cmd.arg("--resume").arg(sid);
    }
    std_cmd
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        // CREATE_NO_WINDOW — keep the console of the CLI hidden.
        use std::os::windows::process::CommandExt;
        std_cmd.creation_flags(0x08000000);
    }

    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("Failed to launch claude: {e}"))?;
    let stdout = child.stdout.take().ok_or("No stdout from claude")?;
    let stderr = child.stderr.take();

    // Store the child so claude_abort can kill it.
    {
        let mut guard = state.child.lock().await;
        // If a previous turn somehow lingers, kill it.
        if let Some(old) = guard.as_mut() {
            let _ = old.start_kill();
        }
        *guard = Some(child);
    }

    let mut reader = BufReader::new(stdout).lines();
    let mut interrupted = false; // AskUserQuestion ends the turn early
    let mut saw_result = false;
    let mut stderr_buf = String::new();
    // Every stream_event carries the session id; only report it when it changes.
    let mut last_session = String::new();

    while let Ok(Some(line)) = reader.next_line().await {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        if let Some(sid) = v.get("session_id").and_then(|s| s.as_str()) {
            if sid != last_session {
                last_session = sid.to_string();
                let _ = on_event.send(json!({ "kind": "session", "id": sid }));
            }
        }

        match v.get("type").and_then(|t| t.as_str()) {
            Some("stream_event") => {
                if let Some(t) = text_delta(&v) {
                    let _ = on_event.send(json!({ "kind": "delta", "text": t }));
                }
            }
            Some("assistant") => {
                let content = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array());
                if let Some(blocks) = content {
                    for block in blocks {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("thinking") => {
                                let t = block.get("thinking").and_then(|x| x.as_str()).unwrap_or("");
                                if !t.trim().is_empty() {
                                    let _ = on_event.send(json!({ "kind": "thinking", "text": t }));
                                }
                            }
                            Some("text") => {
                                let t = block.get("text").and_then(|x| x.as_str()).unwrap_or("");
                                if !t.trim().is_empty() {
                                    let _ = on_event.send(json!({ "kind": "text", "text": t }));
                                }
                            }
                            Some("tool_use") => {
                                let name = block.get("name").and_then(|n| n.as_str()).unwrap_or("");
                                let input = block.get("input").cloned().unwrap_or(Value::Null);
                                if name == "AskUserQuestion" {
                                    if let Some(q) = input
                                        .get("questions")
                                        .and_then(|qs| qs.as_array())
                                        .and_then(|qs| qs.first())
                                    {
                                        let question = q
                                            .get("question")
                                            .and_then(|x| x.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        let options: Vec<String> = q
                                            .get("options")
                                            .and_then(|o| o.as_array())
                                            .map(|arr| arr.iter().filter_map(option_label).collect())
                                            .unwrap_or_default();
                                        let _ = on_event.send(
                                            json!({ "kind": "ask_user", "question": question, "options": options }),
                                        );
                                    }
                                    interrupted = true;
                                    break;
                                } else if name == "Edit" || name == "Write" || name == "MultiEdit" {
                                    let _ = on_event.send(
                                        json!({ "kind": "edit", "name": name, "input": input }),
                                    );
                                } else {
                                    let _ = on_event.send(json!({
                                        "kind": "tool",
                                        "name": name,
                                        "detail": tool_detail(&input)
                                    }));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if interrupted {
                    break;
                }
            }
            Some("result") => {
                saw_result = true;
                let is_error = v.get("is_error").and_then(|b| b.as_bool()).unwrap_or(false);
                let raw = v.get("result").and_then(|r| r.as_str()).unwrap_or("");
                let text = match anthropic_refused_hint(raw, is_error && direct_anthropic) {
                    Some(hint) => format!("{raw}\n\n{hint}"),
                    None => raw.to_string(),
                };
                let text = text.as_str();
                if let Some((question, options)) = parse_ask_user(text) {
                    let _ = on_event
                        .send(json!({ "kind": "ask_user", "question": question, "options": options }));
                } else {
                    let _ = on_event
                        .send(json!({ "kind": "result", "text": text, "is_error": is_error }));
                }
            }
            _ => {}
        }
    }

    // Drain stderr (best-effort) for diagnostics if nothing else came through.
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

    // Reap the stored child for its exit code (stdout is closed, so it is
    // exiting). An empty slot means claude_abort took it.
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

    if stream_ended_early(saw_result, interrupted, aborted, &last_session) {
        // The session started but the CLI died before its result line (a
        // dropped connection the CLI didn't report). Say so in the shape the
        // frontend already resumes from.
        let tail = stderr_buf.trim();
        let text = if tail.is_empty() {
            "Connection stopped (stream ended early)".to_string()
        } else {
            format!("Connection stopped (stream ended early)\n{tail}")
        };
        let _ = on_event.send(json!({ "kind": "result", "text": text, "is_error": true }));
    }

    if interrupted {
        // Turn ended early on a question; suppress "done" so the UI shows chips.
        let _ = on_event.send(json!({ "kind": "awaiting" }));
    } else {
        // Lead with a readable hint when the CLI was too old for the model.
        let stderr_out = match cli_too_old_hint(&model, &stderr_buf, using_bundled) {
            Some(hint) => format!("{hint}\n\n{}", stderr_buf.trim()),
            None => stderr_buf.trim().to_string(),
        };
        let _ = on_event.send(json!({ "kind": "done", "stderr": stderr_out, "code": exit_code }));
    }
    Ok(())
}

#[tauri::command]
pub async fn claude_abort(state: tauri::State<'_, ChatState>) -> Result<(), String> {
    let mut guard = state.child.lock().await;
    if let Some(child) = guard.as_mut() {
        let _ = child.start_kill();
    }
    *guard = None;
    Ok(())
}
