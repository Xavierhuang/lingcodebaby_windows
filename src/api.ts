import { invoke, Channel } from "@tauri-apps/api/core";

export interface DirEntry { name: string; path: string; is_dir: boolean; }
export interface Prefs {
  model: string;
  play_sounds: boolean;
  use_custom_endpoint: boolean;
  custom_endpoint_url: string;
  custom_endpoint_model?: string;
  custom_endpoint_row_seen?: boolean;
  onboarding_complete: boolean;
  appearance: string;
  remote_access?: boolean;
  remote_host_id?: string;
  /** Codex model slug; empty = Codex's own setting (codex.rs). */
  codex_model?: string;
  /** Codex reasoning effort; empty = Codex's own setting. */
  codex_effort?: string;
}
/** A model this PC's Codex offers (`codex debug models`). */
export interface CodexModel {
  slug: string;
  name: string;
  description: string;
  efforts: string[];
  default_effort: string;
}
/** What Run app starts (src-tauri/src/runapp.rs). */
export interface RunTarget {
  kind: "web" | "command" | "open";
  label: string;
  badge: string;
  command: string | null;
  path: string | null;
}
/** `label` is the model-picker row text for the endpoint (model "custom"). */
export interface EndpointConfig { enabled: boolean; url: string; key_present: boolean; model: string; label: string; }

/** One rendered transcript row, as persisted. `clean` mirrors the Mac
 *  thinkingOnly flag inverted: clean rows are always shown, the rest only with
 *  View ▸ Show Claude Thinking on. */
export interface StoredMessage { kind: string; text: string; clean: boolean; }
/** `<project>/.lingcode/chat-baby.json`. `session` is the opaque CLI session id
 *  replayed via `claude --resume` so the agent keeps its own context too. */
export interface StoredHistory {
  session: string | null;
  model: string | null;
  messages: StoredMessage[];
  /** Set by the Rust side when the rows came from the legacy shared chat.json;
   *  the session id is deliberately dropped in that case. */
  adopted_legacy?: boolean;
}

export interface ReviewChange { id: string; file: string; diff: string; }

export const api = {
  reviewBegin: (folder: string) => invoke<string>("review_begin", { folder }),
  reviewFinish: (turn: string, files: string[]) => invoke<ReviewChange[]>("review_finish", { turn, files }),
  reviewResolve: (id: string, undo: boolean) => invoke<void>("review_resolve", { id, undo }),
  dictate: () => invoke<string>("voice_input"),
  cancelVoice: () => invoke<void>("voice_cancel"),
  listDir: (path: string) => invoke<DirEntry[]>("list_dir", { path }),
  projectFiles: (folder: string) => invoke<{ files: string[]; truncated: boolean }>("project_files", { folder }),
  readFile: (path: string) => invoke<string>("read_text_file", { path }),
  writeFile: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  createFile: (parent: string, name: string) => invoke<string>("create_file", { parent, name }),
  createDir: (parent: string, name: string) => invoke<string>("create_dir", { parent, name }),
  renamePath: (from: string, toName: string) => invoke<string>("rename_path", { from, toName }),
  trashPath: (path: string) => invoke<void>("trash_path", { path }),
  revealInExplorer: (path: string) => invoke<void>("reveal_in_explorer", { path }),
  scaffoldAgentFiles: (folder: string) => invoke<string | null>("scaffold_agent_files", { folder }),

  desktopModels: () => invoke<[string, string][]>("desktop_models"),
  getPrefs: () => invoke<Prefs>("get_prefs"),
  setPrefs: (prefs: Prefs) => invoke<void>("set_prefs", { prefs }),

  claudeAbort: () => invoke<void>("claude_abort"),
  // Opens a console running `claude login` with the CLI the chat uses (the
  // bundled copy on Windows, which is not on the user's PATH).
  claudeLogin: () => invoke<string>("claude_login"),
  /** "ready" | "signed_out" | "api_key" | "not_installed" */
  codexStatus: () => invoke<string>("codex_status"),
  codexLogin: () => invoke<string>("codex_login"),
  codexInstall: () => invoke<string>("codex_install"),
  codexModels: () => invoke<CodexModel[]>("codex_models"),

  // Per-project chat transcript + attachments under <project>/.lingcode/.
  historyLoad: (folder: string) => invoke<StoredHistory | null>("history_load", { folder }),
  historySave: (folder: string, doc: StoredHistory) => invoke<void>("history_save", { folder, doc }),
  historyClear: (folder: string) => invoke<void>("history_clear", { folder }),
  attachSave: (folder: string, dataBase64: string, ext: string) =>
    invoke<string>("attach_save", { folder, dataBase64, ext }),
  attachRemove: (path: string) => invoke<void>("attach_remove", { path }),

  // LingCode Cloud managed backend (Postgres + auth + storage + functions).
  cloudConnectBackend: (folder: string) => invoke<void>("cloud_connect_backend", { folder }),
  /** Folder-open auto-wiring. Resolves true only the first time a folder is
   *  wired, so the caller posts the "connected" note once. */
  cloudAutoconnectBackend: (folder: string) => invoke<boolean>("cloud_autoconnect_backend", { folder }),

  // Deploy
  deployApiBase: () => invoke<string>("deploy_api_base"),
  deploySignin: () => invoke<string>("deploy_signin"),
  deployLoadConfig: (folder: string) => invoke<any>("deploy_load_config", { folder }),
  deploySaveConfig: (folder: string, config: any) => invoke<void>("deploy_save_config", { folder, config }),
  deployGetSavedToken: () => invoke<string | null>("deploy_get_saved_token"),
  deploySaveToken: (token: string) => invoke<void>("deploy_save_token", { token }),
  deployDeleteToken: () => invoke<void>("deploy_delete_token"),
  deploySlugify: (input: string) => invoke<string>("deploy_slugify", { input }),
  deployHasIndex: (folder: string) => invoke<boolean>("deploy_has_index", { folder }),
  runTarget: (folder: string) => invoke<RunTarget | null>("run_target", { folder }),
  runStart: (folder: string) => invoke<RunTarget>("run_start", { folder }),
  runStatus: (folder: string) => invoke<{ running: boolean | null }>("run_status", { folder }),
  remoteRegister: () => invoke<{ hostId: string; name: string; wsUrl: string }>("remote_register"),
  remoteCreateHelperLink: () => invoke<{ url: string; expiresAt: number }>("remote_create_helper_link"),
  remoteStopSharing: () => invoke<void>("remote_stop_sharing"),
  deployCheck: (token: string, slug: string, exclude: string | null) =>
    invoke<any>("deploy_check", { token, slug, exclude }),

  // Quinny (executable specification language, bundled with the app).
  quinnyAvailable: () => invoke<boolean>("quinny_available"),
  quinnyRun: (subcommand: string, path: string) =>
    invoke<{ exit_code: number; output: string }>("quinny_run", { subcommand, path }),
  quinnyNewFile: (dir: string, name: string) =>
    invoke<string>("quinny_new_file", { dir, name }),
  quinnyNewProject: (folder: string, description: string) =>
    invoke<string>("quinny_new_project", { folder, description }),

  // Personal Anthropic API key (Keychain-backed fallback for signed-out users).
  anthropicKeyPresent: () => invoke<boolean>("anthropic_key_present"),
  anthropicKeySave: (key: string) => invoke<void>("anthropic_key_save", { key }),
  anthropicKeyDelete: () => invoke<void>("anthropic_key_delete"),
  deepseekKeyPresent: () => invoke<boolean>("deepseek_key_present"),
  deepseekKeySave: (key: string) => invoke<void>("deepseek_key_save", { key }),
  deepseekKeyDelete: () => invoke<void>("deepseek_key_delete"),
  openaiKeyPresent: () => invoke<boolean>("openai_key_present"),
  openaiKeySave: (key: string) => invoke<void>("openai_key_save", { key }),
  openaiKeyDelete: () => invoke<void>("openai_key_delete"),

  // Custom Anthropic-compatible endpoint (URL + key config sheet).
  endpointGetConfig: () => invoke<EndpointConfig>("endpoint_get_config"),
  endpointSaveConfig: (url: string, key: string, enabled: boolean, model: string) =>
    invoke<void>("endpoint_save_config", { url, key, enabled, model }),
  endpointDisable: () => invoke<void>("endpoint_disable"),
};

// ---- Claude streaming ----
export type ChatEvent =
  | { kind: "session"; id: string }
  | { kind: "text"; text: string }
  /** A token chunk of the reply as it is written; the whole block follows as "text". */
  | { kind: "delta"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; detail: string; changedFile?: string }
  | { kind: "edit"; name: string; input: any }
  | { kind: "ask_user"; question: string; options: string[] }
  | { kind: "result"; text: string; is_error: boolean }
  | { kind: "awaiting" }
  | { kind: "done"; stderr: string; code?: number | null };

/** The two Codex rows: ChatGPT plan, and the user's OpenAI API key (codex.rs). */
export function isCodexModel(model: string): boolean {
  return model === "codex" || model === "codex-api";
}

export function claudeSend(
  args: { message: string; cwd: string; model: string; resume: string | null; attachments: string[] },
  onEvent: (e: ChatEvent) => void
): Promise<void> {
  const channel = new Channel<ChatEvent>();
  channel.onmessage = onEvent;
  // Codex runs its own CLI (codex.rs) and emits the same events.
  const command = isCodexModel(args.model) ? "codex_send" : "claude_send";
  return invoke<void>(command, { ...args, onEvent: channel });
}

export function deployUpload(
  args: { folder: string; token: string; slug: string | null; title: string; workerId: string | null },
  onEvent: (e: { kind: string; text?: string }) => void
): Promise<{ url: string; workerId: string | null }> {
  const channel = new Channel<{ kind: string; text?: string }>();
  channel.onmessage = onEvent;
  return invoke("deploy_upload", { ...args, onEvent: channel });
}
