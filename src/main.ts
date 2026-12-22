import "./styles.css";
import { api, type RunTarget } from "./api";
import { FileTree } from "./tree";
import { FilesEditor } from "./files";
import { quickOpen } from "./quick-open";
import { ChatPanel } from "./chat";
import { ChatStore, ConversationsPane } from "./conversations";
import { PanelPane } from "./panel";
import { showSettings } from "./settings";
import { RemoteHost } from "./remote";
import { PANE, badgeForTarget, nativeRunText, paneLayout, projectRootFor } from "./simple-logic";
import { runDeploy } from "./deploy";
import { checkForUpdates } from "./updater";
import { alertDialog, promptText, confirmDialog } from "./ui";
import { showEndpointSheet, ENDPOINT_CHANGED } from "./endpoint";
import { showOnboarding, showOnboardingIfNeeded } from "./onboarding";
import { connectBackendToFolder, openBackendConsole } from "./cloud";
import { Appearance, applyAppearance, isDark, onAppearanceChange } from "./theme";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

// The Simple workspace: 48px top bar over conversations | chat | panel.
// Widths and behaviour follow the Mac app's SimpleWorkspaceView.
const app = document.getElementById("app")!;
app.innerHTML = `
  <div class="topbar">
    <div class="project">
      <span class="project-name none">Open a project to start</span>
      <span class="pill kind" hidden></span>
    </div>
    <span class="spacer"></span>
    <button class="btn primary run" hidden title="Reload the preview">▶ Run app</button>
    <button class="btn publish" hidden title="Put this project online">↑ Publish</button>
    <button class="btn share" title="Invite a helper: they can chat with this PC's agent for 2 hours">Share…</button>
    <span class="pill helper-live" hidden title="A helper link is active"></span>
    <button class="btn icon settings" title="Settings">⚙</button>
  </div>
  <div class="panes">
    <div class="conversations"></div>
    <div class="pane-divider conv-divider"></div>
    <div class="chat"><button class="btn icon show-chats" hidden title="Show chats">⟩</button><div class="chat-body"></div></div>
    <div class="pane-divider drag" data-target="panel"></div>
    <div class="panel"></div>
  </div>`;

const el = <T extends HTMLElement>(sel: string) => app.querySelector(sel) as T;
const projectName = el<HTMLElement>(".project-name");
const kindPill = el<HTMLElement>(".pill.kind");
const runBtn = el<HTMLButtonElement>(".btn.run");
const publishBtn = el<HTMLButtonElement>(".btn.publish");
const shareBtn = el<HTMLButtonElement>(".btn.share");
const helperPill = el<HTMLElement>(".pill.helper-live");
const settingsBtn = el<HTMLButtonElement>(".btn.settings");
const conversationsEl = el<HTMLElement>(".conversations");
const convDivider = el<HTMLElement>(".conv-divider");
const showChatsBtn = el<HTMLButtonElement>(".show-chats");
const chatEl = el<HTMLElement>(".chat");
const panelEl = el<HTMLElement>(".panel");
const panelDivider = el<HTMLElement>(".pane-divider.drag");

// Current Claude model — the composer picker and View → Claude Model agree.
let currentModel = "lingmodel";
const LOCAL_MODELS: Record<string, string> = {
  lingmodel: "LingModel", default: "Default", opus: "Opus", sonnet: "Sonnet",
  haiku: "Haiku",
  "deepseek-v4-pro": "DeepSeek V4 Pro", "deepseek-v4-flash": "DeepSeek V4 Flash",
  codex: "Codex (ChatGPT)", "codex-api": "Codex (OpenAI API key)",
};

let modelNames = { ...LOCAL_MODELS, "claude-opus-5-6": "Opus 5.6", "claude-sonnet-5-6": "Sonnet 5.6",
  opus55: "Opus 5.5", fable52: "Fable 5.2", fable51: "Fable 5.1", fable: "Fable" } as Record<string, string>;

async function loadDesktopCatalog() {
  try {
    const pins = await api.desktopModels();
    if (pins.length) modelNames = { ...LOCAL_MODELS, ...Object.fromEntries(pins) };
    chat.setModelOptions(modelNames, currentModel);
    await refreshEndpointRow(false);
  } catch { /* Web previews without a native host use bundled choices. */ }
}

const conversations = new ConversationsPane(conversationsEl);
const chat = new ChatPanel(el(".chat-body"));
const panel = new PanelPane(panelEl);
const tree = new FileTree(panel.treeHost);
const editor = new FilesEditor(panel.editorHost, isDark());

chat.setModelOptions(modelNames, currentModel);
void listen("desktop-catalog", loadDesktopCatalog).catch(() => {});
void loadDesktopCatalog();

// The custom endpoint's row exists only while one is saved. endpoint.rs moves
// prefs.model onto it on Save and off it on Turn Off, so follow prefs here.
async function refreshEndpointRow(followPrefs: boolean) {
  try {
    const ep = await api.endpointGetConfig();
    const names = ep.enabled && ep.key_present ? { ...modelNames, custom: ep.label } : modelNames;
    if (followPrefs) currentModel = (await api.getPrefs()).model;
    chat.setModelOptions(names, currentModel);
  } catch { /* outside Tauri the static list stands */ }
}
window.addEventListener(ENDPOINT_CHANGED, () => { void refreshEndpointRow(true); });

function setModel(m: string, persist = true) {
  currentModel = m;
  chat.setCurrentModel(m);
  if (persist) persistPrefs();
}
chat.onModelChange = (m) => setModel(m);

// CodeMirror picks its palette in JS, so it can't follow the CSS token blocks —
// push each change into it. Fires immediately with the current state, and again
// whenever the menu or the OS flips.
onAppearanceChange((dark) => editor.setDark(dark));

let currentAppearance: Appearance = "system";
function setAppearance(mode: Appearance, persist = true) {
  currentAppearance = mode;
  applyAppearance(mode);
  if (persist) persistPrefs();
}

let folder: string | null = null;
let store: ChatStore | null = null;
/** What Run app starts for the open folder (runapp.rs); null = nothing yet. */
let runTarget: RunTarget | null = null;
let runPoll: number | undefined;

// ---- layout: pane widths + collapse, persisted in localStorage --------------
const LS = { conv: "lingcodebaby.simple.conversationsCollapsed", panelW: "lingcodebaby.simple.panelWidth", panelC: "lingcodebaby.simple.panelCollapsed", steps: "lingcodebaby.simple.showAllSteps" };
const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
let conversationsHidden = lsGet(LS.conv) === "1";
let panelWidth = Math.max(PANE.previewMinimum, Number(lsGet(LS.panelW)) || PANE.preview);
panel.setCollapsed(lsGet(LS.panelC) === "1");

function applyLayout() {
  const { conversations: convW, panel: panelW } = paneLayout(window.innerWidth, {
    panelWidth, conversationsHidden, panelHidden: panel.isCollapsed(),
  });
  conversationsEl.classList.toggle("collapsed", convW === 0);
  convDivider.hidden = convW === 0;
  showChatsBtn.hidden = convW !== 0;
  const stripOnly = panelW === PANE.previewCollapsed;
  panelDivider.classList.toggle("drag", !stripOnly);
  panelEl.style.width = panelW + "px";
  chatEl.style.minWidth = PANE.chatMinimum + "px";
}
window.addEventListener("resize", applyLayout);
conversations.onHide = () => { conversationsHidden = true; lsSet(LS.conv, "1"); applyLayout(); };
showChatsBtn.onclick = () => { conversationsHidden = false; lsSet(LS.conv, "0"); applyLayout(); };
panel.onCollapsedChange = (c) => { lsSet(LS.panelC, c ? "1" : "0"); applyLayout(); };
panelDivider.addEventListener("mousedown", (e) => {
  if (panel.isCollapsed()) return;
  e.preventDefault();
  const startX = e.clientX;
  const startW = panelEl.getBoundingClientRect().width;
  const move = (ev: MouseEvent) => {
    const max = window.innerWidth - (conversationsHidden ? 0 : PANE.conversations + PANE.divider) - PANE.chatMinimum - PANE.dragBand;
    panelWidth = Math.max(PANE.previewMinimum, Math.min(max, startW - (ev.clientX - startX)));
    applyLayout();
  };
  const up = () => { document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); lsSet(LS.panelW, String(Math.round(panelWidth))); };
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
});
chat.setShowAllSteps(lsGet(LS.steps) === "1");

// ---- wiring ----
chat.getCwd = () => folder;
chat.getModel = () => currentModel;
chat.onFilesModified = async () => {
  await Promise.all([tree.refreshAll(), editor.refresh()]);
  panel.setReview(chat.editedFiles());
  panel.preview.projectEdited();
};
// The agent wrote a file — show it in the Files tab's editor, like the Mac
// ClaudeChatDelegate claudeChat:didWriteFileAtPath: hook does.
chat.onFileWritten = async (path) => {
  if (!path) return;
  if (editor.editing || (panel.preview.isLocal && !panel.showingFiles)) await editor.refresh();
  else await openFile(projectFile(path), false);
};
chat.onAskUser = async () => {
  try {
    const win = getCurrentWindow();
    if (!(await win.isFocused())) await win.requestUserAttention(UserAttentionType.Informational);
  } catch { /* not fatal — the chime already fired */ }
};
chat.onRunApp = () => runApp();
panel.onRunApp = () => runApp();
chat.onLocalServer = url => panel.preview.suggest(url);
chat.onPreviewLink = url => {
  panel.showPreview();
  panel.preview.open(url);
};
chat.onPublish = () => runDeploy(folder);
chat.onOpenFolder = () => doOpenFolder();
chat.onChatSaved = () => refreshConversations();
chat.onBusyChange = (busy) => {
  conversations.setRunning(busy ? chat.currentChatId() : null);
  if (busy) panel.setReview(chat.editedFiles().map(({file, diff}) => ({file, diff})));
  runBtn.disabled = busy;
  runBtn.title = busy ? "Wait for the current reply to finish — the app is being changed right now." : "Run your app";
};

conversations.onNew = () => newChat();
conversations.onSelect = (id) => selectChat(id);
conversations.onDelete = (id) => deleteChat(id);
conversations.onSwitchProject = () => doOpenFolder();

tree.onOpenFile = (path) => openFile(path, true);
tree.onRename = (from, to) => editor.rename(from, to);
tree.canTrash = path => editor.canTrash(path);
tree.onTrash = path => editor.trashed(path);
panel.onReviewFile = path => void openFile(projectFile(path), true);
panel.onReviewAction = async (id, file, undo) => {
  if (!chat.hasChange(id) || chat.isBusy()) return;
  if (undo && !await confirmDialog("Restore " + file + " to its state before the last agent turn?", "Undo changes")) return;
  if (!chat.hasChange(id) || chat.isBusy()) return;
  if (undo && !editor.canTrash(projectFile(file))) {
    await alertDialog("Save or discard your open draft before undoing this edit.");
    return;
  }
  try {
    await api.reviewResolve(id, undo);
    if (!chat.hasChange(id)) return;
    chat.resolveChange(id, undo);
    panel.setReview(chat.editedFiles());
    if (undo) {
      await editor.refresh();
      panel.preview.projectEdited();
    }
  } catch (e) { await alertDialog(String(e)); }
};
panel.onQuickOpen = () => {
  if (!folder) { void doOpenFile(); return; }
  const project = folder;
  void quickOpen(project, path => {
    if (project === folder) void openFile(projectFile(path), true);
  });
};
editor.onSelection = path => tree.selectPath(path);
editor.onDirtyChange = updateTitle;
editor.onSaved = path => {
  chat.editorSaved(path);
  panel.preview.projectEdited();
};
getCurrentWindow().onCloseRequested(async event => {
  document.querySelector<HTMLDialogElement>(".quick-open")?.close();
  if (!await editor.canClose()) event.preventDefault();
}).catch(error => console.error("Could not register the unsaved changes prompt", error));

runBtn.onclick = () => runApp();
publishBtn.onclick = () => runDeploy(folder);
shareBtn.onclick = () => { void inviteHelper(); };
helperPill.onclick = () => { void stopSharing(); };
settingsBtn.onclick = () => openSettings();
function openSettings() { return showSettings(
  { appearance: currentAppearance, playSounds: chat.playSounds, showAllSteps: chat.getShowAllSteps(),
    remoteAccess: remoteOn, remoteStatus: remote.statusText,
    codexModel: codexChoice.model, codexEffort: codexChoice.effort },
  {
    onAppearance: (a) => setAppearance(a),
    onSounds: (on) => { chat.playSounds = on; persistPrefs(); },
    onShowAllSteps: (on) => { chat.setShowAllSteps(on); lsSet(LS.steps, on ? "1" : "0"); },
    onRemoteAccess: (on) => { void setRemoteAccess(on); },
    onCodex: (model, effort) => { void saveCodexChoice(model, effort); },
    codexModels: () => api.codexModels(),
    anthropicKey: doConfigureAnthropicKey,
    deepseekKey: doConfigureDeepSeekKey,
    openaiKey: doConfigureOpenAIKey,
    customEndpoint: showEndpointSheet,
    signOut: doSignOut,
    checkUpdates: () => checkForUpdates(false),
    welcome: () => showOnboarding(false),
  },
); }

// ---- remote access + "Invite a helper" --------------------------------------
// remote.ts offers the project's chats to lingcode.dev/remote; a helper link
// lets someone else chat with them for two hours.
const remote = new RemoteHost(chat, {
  project: () => (folder ? baseName(folder) : null),
  list: async () => (store ? store.list() : []),
  load: async (id) => (store ? store.load(id) : null),
  open: (id) => selectChat(id),
  create: () => newChat(),
});
let remoteOn = false;
let helperTimer: number | undefined;

async function setRemoteAccess(on: boolean) {
  remoteOn = on;
  try { const p = await api.getPrefs(); await api.setPrefs({ ...p, remote_access: on }); } catch { /* keep going */ }
  if (on) await remote.start(); else { remote.stop(); setHelperPill(0); }
}

function setHelperPill(until: number) {
  window.clearTimeout(helperTimer);
  helperPill.hidden = !until || until < Date.now();
  if (helperPill.hidden) return;
  const at = new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  helperPill.textContent = `🙋 Helper can chat until ${at} · Stop`;
  helperTimer = window.setTimeout(() => setHelperPill(0), until - Date.now());
}

async function inviteHelper() {
  const ok = await confirmDialog(
    "Invite a helper?\n\nThey get a link that lets them chat with this PC's AI agent for 2 hours. The agent can change files and run programs on this PC, so only invite someone you trust. You can stop it any time.",
    "Create link");
  if (!ok) return;
  if (!remoteOn) await setRemoteAccess(true);
  try {
    const link = await api.remoteCreateHelperLink();
    try { await navigator.clipboard.writeText(link.url); } catch { /* shown below */ }
    setHelperPill(link.expiresAt);
    await alertDialog(`Helper link copied. Send it to your helper:\n\n${link.url}\n\nIt works for 2 hours, while LingCodeBaby is open. Click the 🙋 Helper pill at the top to stop it early.`);
  } catch (e) {
    await alertDialog(`Couldn't create a helper link: ${String(e)}`);
  }
}

async function stopSharing() {
  if (!(await confirmDialog("Stop sharing? Your helper's link stops working right away.", "Stop sharing"))) return;
  try { await api.remoteStopSharing(); setHelperPill(0); }
  catch (e) { await alertDialog(`Couldn't stop sharing: ${String(e)}`); }
}

remote.onStatus = (status) => {
  shareBtn.classList.toggle("live", status === "online");
};
void (async () => {
  try { const p = await api.getPrefs(); if (p.remote_access) { remoteOn = true; await remote.start(); } } catch { /* off */ }
})();

async function runApp() {
  if (!folder) { doOpenFolder(); return; }
  panel.showPreview();
  if (panel.preview.isLocal) { panel.preview.reload(); return; }
  const project = folder;
  // Look again: the agent may just have built the app or written .lingcode/run.json.
  await refreshRunTarget();
  if (folder !== project || !runTarget || runTarget.kind === "web" || panel.preview.isLocal) return;
  const label = runTarget.label;
  panel.preview.setNativeRun(nativeRunText(label, null, true));
  try {
    await api.runStart(folder);
    window.setTimeout(() => { void refreshRunStatus(); }, 2500);
  } catch (e) {
    if (folder === project) panel.preview.setNativeRun(nativeRunText(label, false), `Couldn't start ${label}: ${String(e)}`);
  }
}

/** Point the Preview at the folder's web page, or at its app's running state. */
async function refreshRunTarget() {
  if (!folder) return;
  const project = folder;
  const target = await api.runTarget(project).catch(() => null);
  if (folder !== project) return;
  runTarget = target;
  kindPill.textContent = badgeForTarget(runTarget);
  if (runTarget?.kind === "web" && runTarget.path) {
    panel.preview.setPreview(runTarget.path);
  } else if (runTarget) {
    panel.preview.setNativeRun(nativeRunText(runTarget.label, null));
    void refreshRunStatus();
  } else {
    panel.preview.setPreview(null);
  }
  window.clearInterval(runPoll);
  // Only a Windows program can be checked by name; poll it so the Preview
  // tracks the user starting or quitting it outside LingCodeBaby.
  if (runTarget?.kind === "open" && runTarget.path?.toLowerCase().endsWith(".exe")) {
    runPoll = window.setInterval(() => { void refreshRunStatus(); }, 3000);
  }
}

async function refreshRunStatus() {
  if (!folder || !runTarget || runTarget.kind === "web") return;
  const target = runTarget;
  let running: boolean | null = null;
  try { running = (await api.runStatus(folder)).running; } catch { running = null; }
  if (target === runTarget) panel.preview.setNativeRun(nativeRunText(target.label, running));
}

// ---- chats -----------------------------------------------------------------
async function refreshConversations() {
  if (!store) { conversations.setChats([], null); remote.chatsChanged(); return; }
  conversations.setChats(await store.list(), chat.currentChatId());
  remote.chatsChanged();
}

async function newChat() {
  if (!store) { doOpenFolder(); return; }
  chat.openChat(store.create());
  panel.setReview([]);
  await refreshConversations();
}

async function selectChat(id: string) {
  if (!store) return;
  const doc = await store.load(id);
  if (doc) { chat.openChat(doc); panel.setReview(chat.editedFiles()); }
  await refreshConversations();
}

async function deleteChat(id: string) {
  if (!store) return;
  const ok = await confirmDialog("Delete this chat?\n\nIts transcript is moved to the Recycle Bin. Claude forgets the context. It can't be undone from here.", "Delete");
  if (!ok) return;
  await store.remove(id);
  if (chat.currentChatId() === id) await openLatestOrNew();
  else await refreshConversations();
}

async function openLatestOrNew() {
  if (!store) return;
  const metas = await store.list();
  if (metas.length) await selectChat(metas[0].id);
  else await newChat();
}

// ---- files -----------------------------------------------------------------
function projectFile(path: string) {
  if (!folder || /^(?:[a-z]:|[\\/])/i.test(path)) return path;
  return folder.replace(/[\\/]+$/, "") + "/" + path.replace(/^\.[\\/]/, "");
}

async function openFile(path: string, focus: boolean) {
  panel.showFiles();
  await editor.open(path, focus);
}

async function doOpenFile() {
  const path = await open({ directory: false, multiple: false });
  if (path && typeof path === "string") await openFile(path, true);
}

async function doOpenFolder() {
  const path = await open({ directory: true, multiple: false });
  if (path && typeof path === "string") await loadFolder(path);
}

async function loadFolder(picked: string) {
  const path = projectRootFor(picked);
  if (!await editor.canClose()) return;
  folder = path;
  window.clearInterval(runPoll);
  runTarget = null;
  panel.preview.reset();
  panel.setReview([]);
  store = new ChatStore(path);
  editor.reset();
  chat.setProjectLoading(true);
  chat.setStore(path, store);
  try {
    await tree.setRoot(path);
    conversations.setProject(baseName(path));
    projectName.textContent = baseName(path);
    projectName.classList.remove("none");
    runBtn.hidden = false;
    publishBtn.hidden = false;
    kindPill.hidden = false;
    await refreshRunTarget();
    updateTitle();
    await openLatestOrNew();
  } finally {
    chat.setProjectLoading(false);
  }
  // Wire the LingCode Cloud backend for signed-in users and say so once — the
  // feature is otherwise silent, and "connected" is easy to mistake for
  // "provisioned". Mirrors the Mac note in scaffoldCloudBackend:.
  try {
    if (await api.cloudAutoconnectBackend(path)) {
      chat.postNote(
        "☁️ LingCode Cloud backend connected for this folder — ask the agent to " +
        "add a database, user accounts, or file storage and it will provision one automatically.",
      );
    }
  } catch { /* non-fatal */ }
  // Scaffold screenshot/visual-regression support (no-op unless the bridge is installed).
  try {
    const note = await api.scaffoldAgentFiles(path);
    if (note) chat.postNote(note);
  } catch { /* non-fatal */ }
}

// File → New Quinny Project…  Mirrors EditorWindowController.m newQuinnyProject:
// (Mac Cmd-Shift-N). Prompts for parent folder + project name + one-sentence
// description, then runs `quinny gen "<desc>" -o <folder>/project.qn` and
// opens the resulting folder in this window.
async function doNewQuinnyProject() {
  const name = await promptText("New Quinny project (folder name):", "MyProject");
  if (!name) return;
  const description = await promptText(
    "Describe the project in one sentence:",
    "a Slack clone with channels, DMs, threads, and search",
  );
  if (!description) return;
  const parent = await open({
    directory: true,
    multiple: false,
    defaultPath: folder ?? undefined,
    title: "Choose parent folder for the new project",
  });
  if (!parent || typeof parent !== "string") return;
  const projectPath = `${parent.replace(/[\\/]+$/, "")}/${name}`;
  try {
    await api.quinnyNewProject(projectPath, description);
    await loadFolder(projectPath);
  } catch (e) {
    await alertDialog("Quinny generation failed:\n\n" + String(e));
  }
}

function baseName(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

function updateTitle() {
  const name = folder ? baseName(folder) : "LingCodeBaby";
  const t = (editor.dirty ? "• " : "") + name + (folder ? " — LingCodeBaby" : "");
  if (document.title === t) return;
  document.title = t;
  getCurrentWindow().setTitle(t).catch(() => {});
}

// Settings → Codex model / effort, read by codex.rs on every Codex turn.
const codexChoice = { model: "", effort: "" };
void api.getPrefs().then((p) => { codexChoice.model = p.codex_model ?? ""; codexChoice.effort = p.codex_effort ?? ""; }, () => {});
async function saveCodexChoice(model: string, effort: string) {
  codexChoice.model = model;
  codexChoice.effort = effort;
  try {
    const current = await api.getPrefs();
    await api.setPrefs({ ...current, codex_model: model, codex_effort: effort });
  } catch { /* ignore */ }
}

async function persistPrefs() {
  // Fetch-merge-set: the Prefs shape carries endpoint + onboarding fields owned
  // by other subsystems. Sending just {model, play_sounds} would clobber them
  // back to Rust defaults. Read current first, apply just the fields we own.
  try {
    const current = await api.getPrefs();
    await api.setPrefs({
      ...current,
      model: currentModel,
      play_sounds: chat.playSounds,
      appearance: currentAppearance,
    });
  } catch { /* ignore */ }
}

// Prompt for a personal Anthropic API key and save it into the OS Keychain.
// Mirrors Mac's inline key-entry sheet (LCBAnthropicKey callers). Passing an
// empty string clears the stored key.
async function doConfigureAnthropicKey() {
  const present = await api.anthropicKeyPresent();
  const prompt = present
    ? "Anthropic API key (currently stored — leave empty to keep, or type a new one to replace; type 'delete' to clear):"
    : "Paste your Anthropic API key (sk-ant-…). Stored in the OS Keychain, never on disk:";
  const value = await promptText(prompt, "");
  if (value === null) return; // cancelled — no change
  try {
    if (value.trim().toLowerCase() === "delete") {
      await api.anthropicKeyDelete();
      await alertDialog("Personal Anthropic API key removed.");
    } else if (value.trim().length > 0) {
      await api.anthropicKeySave(value);
      await alertDialog("Anthropic API key saved to the OS Keychain.");
    }
  } catch (e) {
    await alertDialog("Could not save the key: " + String(e));
  }
}

// Same shape for the DeepSeek key, used by the DeepSeek rows of the model picker.
async function doConfigureDeepSeekKey() {
  const present = await api.deepseekKeyPresent();
  const prompt = present
    ? "DeepSeek API key (currently stored — leave empty to keep, or type a new one to replace; type 'delete' to clear). Used by the DeepSeek models."
    : "Paste your DeepSeek API key from platform.deepseek.com. Used by the DeepSeek models; stored in the OS Keychain, never on disk:";
  const value = await promptText(prompt, "");
  if (value === null) return;
  try {
    if (value.trim().toLowerCase() === "delete") {
      await api.deepseekKeyDelete();
      await alertDialog("DeepSeek API key cleared.");
    } else if (value.trim().length > 0) {
      await api.deepseekKeySave(value);
      await alertDialog("DeepSeek API key saved to the OS Keychain.");
    }
  } catch (e) {
    await alertDialog("Could not save the DeepSeek API key: " + String(e));
  }
}

// The "Codex (OpenAI API key)" row bills this key per use (openai_key.rs).
async function doConfigureOpenAIKey() {
  const present = await api.openaiKeyPresent();
  const prompt = present
    ? "OpenAI API key (currently stored — leave empty to keep, or type a new one to replace; type 'delete' to clear). Used only by the Codex (OpenAI API key) model."
    : "Paste your OpenAI API key from platform.openai.com. Only the Codex (OpenAI API key) model uses it, and each turn there is billed to your OpenAI account per use. Stored in the OS Keychain, never on disk:";
  const value = await promptText(prompt, "");
  if (value === null) return;
  try {
    if (value.trim().toLowerCase() === "delete") {
      await api.openaiKeyDelete();
      await alertDialog("OpenAI API key cleared.");
    } else if (value.trim().length > 0) {
      await api.openaiKeySave(value);
      await alertDialog("OpenAI API key saved to the OS Keychain. Pick Codex (OpenAI API key) in the model menu to use it.");
    }
  } catch (e) {
    await alertDialog("Could not save the OpenAI API key: " + String(e));
  }
}
chat.onOpenAIKey = () => void doConfigureOpenAIKey();

// Codex uses the user's own `codex` CLI, signed in with ChatGPT (codex.rs).
async function doCodexSignIn() {
  try {
    const status = await api.codexStatus();
    if (status === "not_installed") return doCodexInstall();
    if (status === "ready") {
      await alertDialog("Codex is already signed in with ChatGPT. Pick Codex (ChatGPT) in the model menu to use it.");
      return;
    }
    await alertDialog(await api.codexLogin());
  } catch (e) {
    await alertDialog("Couldn't start Codex sign-in: " + String(e));
  }
}

async function doCodexInstall() {
  const ok = await confirmDialog(
    "Install Codex?\n\nThis opens a console and runs `npm install -g @openai/codex` (Node.js required). " +
      "Codex then uses your own ChatGPT plan, or your OpenAI API key if you pick the Codex (OpenAI API key) model."
  );
  if (!ok) return;
  try {
    await alertDialog(await api.codexInstall());
  } catch (e) {
    await alertDialog("Couldn't start the install: " + String(e));
  }
}

// Sign out of the LingCode account (LingModel + Cloud deploy share the token).
// If that leaves nothing configured, re-show the onboarding gate so the app
// isn't usable signed out. Mirrors Mac AppDelegate.signOut:.
async function doSignOut() {
  const ok = await confirmDialog(
    "Sign out of LingCode?\n\n" +
    "This signs out of your LingCode account (LingModel). If you also use a " +
    "Claude subscription, sign out of that with `claude logout` in your terminal.",
    "Sign Out",
  );
  if (!ok) return;
  try {
    await api.deployDeleteToken();
  } catch (e) {
    await alertDialog("Couldn't sign out: " + String(e));
    return;
  }
  const [key, ep] = await Promise.all([api.anthropicKeyPresent(), api.endpointGetConfig()]);
  if (!key && !(ep.enabled && ep.key_present)) {
    await showOnboarding(true);   // hard gate — nothing is configured any more
  } else {
    await alertDialog("Signed out of LingCode.");
  }
}

// ---- keyboard (in-webview, complements native menu accelerators) ----
window.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || document.querySelector(".modal-overlay")) return;
  const key = e.key.toLowerCase();
  if (key === "p" && !e.shiftKey) panel.onQuickOpen();
  else if (document.querySelector(".quick-open")) return;
  else if (key === "p" && e.shiftKey) panel.showPreview();
  else if (key === "s") void editor.save();
  else if (key === "e" && e.shiftKey) panel.toggleEditor();
  else if (panel.showingFiles && key === "w" && !e.shiftKey) void editor.close();
  else if (panel.showingFiles && key === "tab") editor.cycle(e.shiftKey ? -1 : 1);
  else return;
  e.preventDefault();
  e.stopPropagation();
}, { capture: true }); // Handle workspace shortcuts before CodeMirror's platform keymaps.

// ---- native menu events (the menus still exist; the UI just has homes too) ----
listen<string>("menu", async (ev) => {
  const id = ev.payload;
  if (document.querySelector(".modal-overlay, .quick-open") &&
      ["quick_open", "web_preview", "open_file", "open_folder", "save", "find", "find_next", "find_prev"].includes(id)) return;
  if (id.startsWith("model:")) { setModel(id.slice("model:".length)); return; }
  if (id.startsWith("appearance:")) { setAppearance(id.slice("appearance:".length) as Appearance); return; }
  switch (id) {
    case "quick_open": panel.onQuickOpen(); break;
    case "web_preview": panel.showPreview(); break;
    case "remote_settings": void openSettings(); break;
    case "invite_helper": void inviteHelper(); break;
    case "open_file": await doOpenFile(); break;
    case "open_folder": await doOpenFolder(); break;
    case "new_quinny_project": await doNewQuinnyProject(); break;
    case "save": await editor.save(); break;
    case "deploy": await runDeploy(folder); break;
    case "custom_endpoint": await showEndpointSheet(); break;
    case "anthropic_key": await doConfigureAnthropicKey(); break;
    case "deepseek_key": await doConfigureDeepSeekKey(); break;
    case "openai_key": await doConfigureOpenAIKey(); break;
    case "codex_signin": await doCodexSignIn(); break;
    case "codex_install": await doCodexInstall(); break;
    case "welcome": await showOnboarding(false); break;
    case "find": panel.showFiles(); editor.find(); break;
    case "find_next": panel.showFiles(); editor.find(1); break;
    case "find_prev": panel.showFiles(); editor.find(-1); break;
    case "check_updates": await checkForUpdates(false); break;
    case "stop_claude": chat.abort(); break;
    case "new_conversation": await newChat(); break;
    case "sign_out": await doSignOut(); break;
    case "connect_backend": await connectBackendToFolder(folder); break;
    case "backend_console": await openBackendConsole(); break;
    case "visit_website": await openUrl("https://lingcode.dev").catch(() => {}); break;
    case "thinking:on": chat.setShowThinking(true); break;
    case "thinking:off": chat.setShowThinking(false); break;
    case "sounds:on": chat.playSounds = true; persistPrefs(); break;
    case "sounds:off": chat.playSounds = false; persistPrefs(); break;
  }
}).catch(() => { /* outside Tauri (dev preview) there are no menus */ });

// ---- init ----
applyLayout();
conversations.setProject(null);
(async () => {
  try {
    const prefs = await api.getPrefs();
    setModel(prefs.model, false);
    await refreshEndpointRow(false);
    chat.playSounds = prefs.play_sounds;
    setAppearance((prefs.appearance || "system") as Appearance, false);
  } catch { /* defaults are fine */ }
  updateTitle();
  // First-run onboarding gate — hard gate if nothing is configured yet.
  try { await showOnboardingIfNeeded(); } catch { /* non-fatal */ }
  // Quietly check for updates a few seconds after launch.
  setTimeout(() => checkForUpdates(true), 4000);
  // Dev preview only (VITE_MOCK_TAURI=1): ?folder=<path>&appearance=dark opens
  // the mock project and forces a theme so a headless screenshot has content.
  if (import.meta.env.DEV) {
    const q = new URLSearchParams(location.search);
    const a = q.get("appearance");
    if (a === "light" || a === "dark") setAppearance(a, false);
    const f = q.get("folder");
    if (f) await loadFolder(f);
  }
})();
