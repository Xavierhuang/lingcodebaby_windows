mod anthropic_key;
mod chat;
mod claude_bin;
mod codex;
mod deepseek_key;
mod openai_key;
mod deploy;
mod document;
mod endpoint;
mod fsops;
mod history;
mod prefs;
mod quinny;
mod remote;
mod review;
mod voice;
mod runapp;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Wry};

/// Toggleable menu items we need to keep references to so we can reflect state.
struct MenuState {
    thinking: CheckMenuItem<Wry>,
    sounds: CheckMenuItem<Wry>,
    models: HashMap<String, CheckMenuItem<Wry>>,
    appearances: HashMap<String, CheckMenuItem<Wry>>,
    window_count: AtomicUsize,
}

/// Bring the native model menu in line with a saved / switched-off custom
/// endpoint: the row's text and availability, and which row is checked.
pub(crate) fn sync_custom_endpoint_row(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<MenuState>() else { return };
    let prefs = prefs::get_prefs();
    if let Some(item) = state.models.get(endpoint::TAG) {
        let _ = item.set_text(endpoint::row_label(&prefs.custom_endpoint_url, &prefs.custom_endpoint_model));
        let _ = item.set_enabled(prefs.use_custom_endpoint);
    }
    for (key, item) in state.models.iter() {
        let _ = item.set_checked(*key == prefs.model);
    }
}

fn build_menu(app: &tauri::AppHandle, prefs: &prefs::Prefs) -> tauri::Result<(Menu<Wry>, MenuState)> {
    // Application menu — mirrors the Mac app menu (AppDelegate.setupMenu): the
    // auth-path items (API key, custom endpoint, sign out) live here rather than
    // under View, so the two platforms read the same.
    let app_menu = Submenu::with_items(
        app,
        "LingCodeBaby",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("LingCodeBaby"), None)?,
            &MenuItem::with_id(app, "welcome", "Welcome / Set Up…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "check_updates", "Check for Updates…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "anthropic_key", "Set Anthropic API Key…", true, None::<&str>)?,
            &MenuItem::with_id(app, "deepseek_key", "Set DeepSeek API Key…", true, None::<&str>)?,
            &MenuItem::with_id(app, "openai_key", "Set OpenAI API Key…", true, None::<&str>)?,
            &MenuItem::with_id(app, "codex_signin", "Codex: Sign in with ChatGPT…", true, None::<&str>)?,
            &MenuItem::with_id(app, "codex_install", "Codex: Install Codex…", true, None::<&str>)?,
            &MenuItem::with_id(app, "custom_endpoint", "Custom Endpoint…", true, None::<&str>)?,
            &MenuItem::with_id(app, "sign_out", "Sign Out", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    // File menu
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "new_window", "New Window", true, Some("CmdOrCtrl+N"))?,
            &MenuItem::with_id(app, "new_quinny_project", "New Quinny Project…", true, Some("CmdOrCtrl+Shift+N"))?,
            &MenuItem::with_id(app, "open_file", "Open…", true, Some("CmdOrCtrl+O"))?,
            &MenuItem::with_id(app, "open_folder", "Open Folder…", true, Some("CmdOrCtrl+Shift+O"))?,
            &MenuItem::with_id(app, "quick_open", "Quick Open…", true, Some("CmdOrCtrl+P"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "save", "Save", true, Some("CmdOrCtrl+S"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "deploy", "Deploy to LingCode Cloud", true, Some("CmdOrCtrl+Shift+D"))?,
        ],
    )?;

    // Edit menu — native editing actions + find passthrough.
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "find", "Find…", true, Some("CmdOrCtrl+F"))?,
            &MenuItem::with_id(app, "find_next", "Find Next", true, Some("CmdOrCtrl+G"))?,
            &MenuItem::with_id(app, "find_prev", "Find Previous", true, Some("CmdOrCtrl+Shift+G"))?,
        ],
    )?;

    // Claude Model submenu (radio-like).
    let mk_model = |id: &str, label: &str| -> tauri::Result<CheckMenuItem<Wry>> {
        CheckMenuItem::with_id(app, format!("model:{id}"), label, true, prefs.model == id, None::<&str>)
    };
    let m_lingmodel = mk_model("lingmodel", "LingModel — LingCode account")?;
    let m_default = mk_model("default", "Default (CLI / account)")?;
    let m_opus = mk_model("opus", "Opus — highest quality, highest cost")?;
    // Explicit Opus 5.5: the bare `opus` alias only reaches 5.5 on Claude Code
    // 2.1.280+, and older CLIs reject the concrete id as unrecognized_model —
    // chat.rs turns that into a hint to run `claude update`.
    let m_opus55 = mk_model("opus55", "Opus 5.5 — newest Opus, needs Claude Code 2.1.280+")?;
    let m_sonnet = mk_model("sonnet", "Sonnet — balanced (recommended)")?;
    // Fable rows mirror the Mac model list (AppDelegate.setupMenu); chat.rs maps
    // the aliases to the real `claude-fable-5` / `claude-fable-5-1` ids when it
    // builds the CLI args. Fable 5.1 needs the user's own `claude` CLI to be
    // >= 2.1.251 — Baby runs whatever is installed rather than bundling one, so
    // on an older CLI the API rejects it with claude_code_version_too_old;
    // chat.rs turns that into a readable hint. Fable 5 has no floor.
    let m_fable52 = mk_model("fable52", "Fable 5.2 — Claude 5.2, most capable")?;
    let m_fable51 = mk_model("fable51", "Fable 5.1 — previous Fable")?;
    let m_fable = mk_model("fable", "Fable — Claude 5, fast")?;
    let m_haiku = mk_model("haiku", "Haiku — fastest, lowest cost")?;
    // DeepSeek rows run the same CLI against DeepSeek's endpoint (deepseek_key).
    let m_deepseek_pro = mk_model(deepseek_key::MENU_ROWS[0].0, deepseek_key::MENU_ROWS[0].1)?;
    let m_deepseek_flash = mk_model(deepseek_key::MENU_ROWS[1].0, deepseek_key::MENU_ROWS[1].1)?;
    // The custom endpoint's own row; greyed out until one is saved
    // (`sync_custom_endpoint_row` keeps it current).
    let m_custom = mk_model(
        endpoint::TAG,
        &endpoint::row_label(&prefs.custom_endpoint_url, &prefs.custom_endpoint_model),
    )?;
    m_custom.set_enabled(prefs.use_custom_endpoint)?;
    // Codex runs the user's own `codex` CLI on their ChatGPT plan (codex.rs).
    let m_codex = mk_model(codex::TAG, "Codex — your ChatGPT plan")?;
    // Same CLI billed per use to the user's OpenAI key (openai_key.rs).
    let m_codex_api = mk_model(codex::API_TAG, "Codex — your OpenAI API key (billed per use)")?;
    let model_menu = Submenu::with_items(
        app,
        "Claude Model",
        true,
        &[
            &m_lingmodel,
            &m_default,
            &m_opus,
            &m_opus55,
            &m_sonnet,
            &m_fable52,
            &m_fable51,
            &m_fable,
            &m_haiku,
            &m_deepseek_pro,
            &m_deepseek_flash,
            &m_codex,
            &m_codex_api,
            &m_custom,
        ],
    )?;

    // Appearance submenu. The app followed the OS with no way to override it;
    // "System" keeps that behaviour and is the default. Beyond Mac parity —
    // the Mac app offers no appearance control at all.
    let mk_appearance = |id: &str, label: &str| -> tauri::Result<CheckMenuItem<Wry>> {
        CheckMenuItem::with_id(
            app,
            format!("appearance:{id}"),
            label,
            true,
            prefs.appearance == id,
            None::<&str>,
        )
    };
    let a_system = mk_appearance("system", "System")?;
    let a_light = mk_appearance("light", "Light")?;
    let a_dark = mk_appearance("dark", "Dark")?;
    let appearance_menu =
        Submenu::with_items(app, "Appearance", true, &[&a_system, &a_light, &a_dark])?;

    let thinking = CheckMenuItem::with_id(app, "toggle_thinking", "Show Claude Thinking", true, false, Some("CmdOrCtrl+Shift+T"))?;
    let stop = MenuItem::with_id(app, "stop_claude", "Stop Claude", true, Some("CmdOrCtrl+."))?;
    let sounds = CheckMenuItem::with_id(app, "toggle_sounds", "Play Sounds", true, prefs.play_sounds, None::<&str>)?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "web_preview", "Show Web Preview", true, Some("CmdOrCtrl+Shift+P"))?,
            &PredefinedMenuItem::separator(app)?,
            &thinking,
            &stop,
            &PredefinedMenuItem::separator(app)?,
            // ⇧⌘K on Mac — clears the chat AND the saved history for the folder,
            // and starts a fresh CLI session.
            &MenuItem::with_id(app, "new_conversation", "New Conversation (Clear Chat)", true, Some("CmdOrCtrl+Shift+K"))?,
            &sounds,
            &PredefinedMenuItem::separator(app)?,
            &model_menu,
            &appearance_menu,
        ],
    )?;

    // LingCode Cloud menu — discoverable home for the managed backend (Postgres
    // + auth + storage + functions). The wiring otherwise happens silently when
    // a signed-in user sends a message; these items make it explicit. Mirrors
    // the Mac "LingCode Cloud" menu.
    let cloud_menu = Submenu::with_items(
        app,
        "LingCode Cloud",
        true,
        &[
            &MenuItem::with_id(app, "connect_backend", "Connect Backend to This Folder", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "backend_console", "Open Backend Console", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "remote_settings", "Remote Access…", true, None::<&str>)?,
            &MenuItem::with_id(app, "invite_helper", "Invite a Helper…", true, None::<&str>)?,
        ],
    )?;

    // Help menu — parallels Mac's "LingCode Baby Help" (LCBHelpWindowController)
    // and "Visit lingcode.dev". The Welcome/onboarding entry lives in the app
    // menu, as it does on Mac.
    let help_menu = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "help_window", "LingCodeBaby Help", true, Some("F1"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "visit_website", "Visit lingcode.dev", true, None::<&str>)?,
        ],
    )?;

    let menu = Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &cloud_menu, &help_menu],
    )?;

    let mut models = HashMap::new();
    models.insert("lingmodel".to_string(), m_lingmodel);
    models.insert("default".to_string(), m_default);
    models.insert("opus".to_string(), m_opus);
    models.insert("sonnet".to_string(), m_sonnet);
    models.insert("fable".to_string(), m_fable);
    models.insert("haiku".to_string(), m_haiku);
    models.insert("opus55".to_string(), m_opus55);
    models.insert("fable52".to_string(), m_fable52);
    models.insert("fable51".to_string(), m_fable51);
    models.insert(deepseek_key::MENU_ROWS[0].0.to_string(), m_deepseek_pro);
    models.insert(deepseek_key::MENU_ROWS[1].0.to_string(), m_deepseek_flash);
    models.insert(codex::TAG.to_string(), m_codex);
    models.insert(codex::API_TAG.to_string(), m_codex_api);
    models.insert(endpoint::TAG.to_string(), m_custom);

    let mut appearances = HashMap::new();
    appearances.insert("system".to_string(), a_system);
    appearances.insert("light".to_string(), a_light);
    appearances.insert("dark".to_string(), a_dark);

    Ok((
        menu,
        MenuState { thinking, sounds, models, appearances, window_count: AtomicUsize::new(0) },
    ))
}

/// Deliver a menu command only to the currently focused window, so menu actions
/// don't fan out to every open window. Falls back to a global emit.
fn emit_focused(app: &tauri::AppHandle, payload: String) {
    let target = app
        .webview_windows()
        .into_iter()
        .find(|(_, w)| w.is_focused().unwrap_or(false))
        .map(|(label, _)| label);
    match target {
        Some(label) => {
            let _ = app.emit_to(label, "menu", payload);
        }
        None => {
            let _ = app.emit("menu", payload);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Headless paths run before any window is created, so `--deploy` works from
    // a terminal or CI without flashing a GUI.
    if let Some(code) = deploy::run_cli() {
        std::process::exit(code);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(chat::ChatState::default())
        .manage(review::Reviews::default())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<review::Reviews>().clear(window.label());
                voice::cancel(window.label());
            }
        })
        .setup(|app| {
            endpoint::migrate_to_row();
            let prefs = prefs::get_prefs();
            let (menu, menu_state) = build_menu(app.handle(), &prefs)?;
            app.set_menu(menu)?;
            app.manage(menu_state);
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().0.clone();
            let state = app.state::<MenuState>();

            if let Some(model) = id.strip_prefix("model:") {
                // Radio behaviour: check the chosen model, uncheck the rest.
                for (key, item) in state.models.iter() {
                    let _ = item.set_checked(key == model);
                }
                emit_focused(app, format!("model:{model}"));
                return;
            }

            if let Some(mode) = id.strip_prefix("appearance:") {
                for (key, item) in state.appearances.iter() {
                    let _ = item.set_checked(key == mode);
                }
                emit_focused(app, format!("appearance:{mode}"));
                return;
            }

            match id.as_str() {
                "toggle_thinking" => {
                    let now = state.thinking.is_checked().unwrap_or(false);
                    emit_focused(app, (if now { "thinking:on" } else { "thinking:off" }).into());
                }
                "toggle_sounds" => {
                    let now = state.sounds.is_checked().unwrap_or(true);
                    emit_focused(app, (if now { "sounds:on" } else { "sounds:off" }).into());
                }
                "new_window" => {
                    let n = state.window_count.fetch_add(1, Ordering::SeqCst) + 1;
                    let label = format!("win-{n}");
                    let _ = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
                        .title("LingCodeBaby")
                        .disable_drag_drop_handler()
                        .inner_size(1040.0, 680.0)
                        .center()
                        .build();
                }
                "help_window" => {
                    // Open (or focus) the Help window — a secondary webview
                    // pointing at the bundled help.html. Mirrors Mac's
                    // LCBHelpWindowController showSupportWindow (singleton).
                    if let Some(w) = app.get_webview_window("help") {
                        let _ = w.set_focus();
                    } else {
                        let _ = WebviewWindowBuilder::new(app, "help", WebviewUrl::App("help.html".into()))
                            .title("LingCodeBaby Help")
                            .inner_size(820.0, 700.0)
                            .min_inner_size(480.0, 320.0)
                            .center()
                            .build();
                    }
                }
                other => {
                    emit_focused(app, other.to_string());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            voice::voice_input,
            voice::voice_cancel,
            review::review_begin,
            review::review_finish,
            review::review_resolve,
            fsops::list_dir,
            fsops::project_files,
            fsops::read_text_file,
            fsops::write_text_file,
            fsops::create_file,
            fsops::create_dir,
            fsops::rename_path,
            fsops::trash_path,
            fsops::reveal_in_explorer,
            fsops::scaffold_agent_files,
            fsops::cloud_connect_backend,
            fsops::cloud_autoconnect_backend,
            prefs::get_prefs,
            prefs::set_prefs,
            chat::claude_send,
            chat::claude_abort,
            claude_bin::claude_login,
            codex::codex_send,
            codex::codex_status,
            codex::codex_login,
            codex::codex_install,
            codex::codex_models,
            history::history_load,
            history::history_save,
            history::history_clear,
            history::attach_save,
            history::attach_remove,
            deploy::deploy_api_base,
            deploy::deploy_signin,
            deploy::deploy_load_config,
            deploy::deploy_save_config,
            deploy::deploy_get_saved_token,
            deploy::deploy_save_token,
            deploy::deploy_delete_token,
            deploy::deploy_slugify,
            deploy::deploy_has_index,
            runapp::run_target,
            runapp::run_start,
            runapp::run_status,
            remote::remote_register,
            remote::remote_create_helper_link,
            remote::remote_stop_sharing,
            deploy::deploy_check,
            deploy::deploy_upload,
            quinny::quinny_available,
            quinny::quinny_run,
            quinny::quinny_new_file,
            quinny::quinny_new_project,
            anthropic_key::anthropic_key_present,
            anthropic_key::anthropic_key_save,
            anthropic_key::anthropic_key_delete,
            deepseek_key::deepseek_key_present,
            deepseek_key::deepseek_key_save,
            deepseek_key::deepseek_key_delete,
            openai_key::openai_key_present,
            openai_key::openai_key_save,
            openai_key::openai_key_delete,
            endpoint::endpoint_get_config,
            endpoint::endpoint_save_config,
            endpoint::endpoint_disable,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
