# LingCodeBaby — Cross-platform (Tauri) edition

A cross-platform rewrite of the original macOS-only `LingCodeMini` (Cocoa/Objective-C)
using **Tauri 2** (Rust backend + web UI). Runs on **Windows**, **macOS**, and **Linux**
from one codebase.

## What it is

A chat-first workspace, laid out like the Mac app's Simple mode:

- **Chats** (left, 240 px) — every conversation for the open folder, grouped by
  day, with search. Stored as `<folder>/.lingcode/chats/<id>.json`.
- **Chat** (centre) — uses the selected Claude or Codex CLI. Each finished
  turn folds its commands and edits behind one line ("Edited 2 files · Ran 1
  command"); *Show all steps* expands them. The composer has the model picker
  (Best quality / Fast / Cheap, plus LingModel) and Stop in place of Send.
- **Panel** (right, 400 px, collapsible) — **Preview** of a local server
  or the folder’s `index.html`, **Files** (tree and tabbed [CodeMirror 6](https://codemirror.net/)
  editor), and **Review** (click a changed filename to open it in Files).
- **Top bar** — project name, *Run app* (starts the project or reloads its preview), *Publish*
  (deploy to LingCode Cloud), and Settings.

Plus **Deploy to LingCode Cloud** — tars the open folder and ships it to the
LingCode Cloudflare Workers API.

## Models in 1.8.1

Choose Opus 5.6 or Sonnet 5.6 in the composer or the Claude Model menu. Access uses your Claude account. LingModel stays the default. The app refreshes its signed list of Claude models and Cloud guidance at launch and uses its last verified copy offline.

## Chat and review in 1.8.0

Replies support inline code, bold text and fenced code blocks. **Copy code**
copies the original snippet, including indentation and line breaks.

**Attach** a file, paste a screenshot or drop files into the composer. PDF and
Word (.docx) attachments are converted locally to plain text before sending.
Only selectable PDF text and the main Word document body are included. Scans,
embedded images, passwords, OCR and editing the original document are outside
this workflow. Files can be up to 15 MiB each. Extraction allows up to 250 PDF
pages, 8 MiB of Word body XML and 1 MiB of extracted text per document.

Remove an attachment with its × button or press **Esc** in the composer to clear
pending files. On send, the selected agent receives the file paths. Copies or
extracted text stay in `.lingcode/attachments` inside the project. **Publish**
excludes the private `.lingcode` directory.

On Windows, select the microphone and confirm **Start dictation**. Speak one
phrase and pause. Windows may send speech to Microsoft for online recognition.
Edit the transcript before sending, or press **Esc** while listening to cancel.
If recognition is unavailable, check Windows microphone access and speech
settings or try **Win+H** in the composer.

**Review** shows a count of eligible edits from the latest agent turn.
Changes are already on disk. **Keep** dismisses a change. **Undo** asks for
confirmation and restores the whole file to its pre-turn contents. Review the
diff first, especially if another program edited the file during the turn.
An unsaved draft or a newer disk edit blocks the restore. The next prompt,
switching chats and closing the window end the review. History is read-only.

Review uses an in-memory snapshot of existing UTF-8 project files reported
by the agent. It skips hidden and generated folders, symlinks and binary files.
The snapshot covers up to 10,000 directory entries, 512 KiB per file and
16 MiB overall. Up to 64 changed files receive controls. New and deleted files
can appear in the history without controls.

## Editing a project

Use **Ctrl+P** to find a file by name, abbreviation or relative path.
Quick Open skips hidden entries and common dependency and build folders.
It scans up to 25,000 entries and displays the best 50 matches. Use the
file tree or **File → Open** for files outside those results.

Choose **Full editor** in Files or press **Ctrl+Shift+E** to give the editor
the whole window. **Back to chat** restores the conversation and panel.
**Ctrl+Tab** and **Ctrl+Shift+Tab** cycle through files. **Ctrl+W** closes a tab.
Each tab keeps its own selection, undo history and unsaved edits.

**Ctrl+S** saves the active file. If the agent edits a file you are working on,
your draft stays open. **Reload** takes the disk version after confirmation.
**Save** asks before replacing a conflicting disk version. Closing the window
or changing projects prompts you to save or discard edits.

## Previewing a web app

Press **Ctrl+Shift+P** or choose **View → Show Web Preview**. Click a local
link in the assistant’s reply, choose an address from the dropdown, or enter
an address like `localhost:5173/dashboard` and press Enter. The server must
be running. The editor accepts HTTP and HTTPS on `localhost` and `127.0.0.1`.
Other web links in chat open in the default browser.

**Split** shows Files and Preview side by side. Drag the divider or focus it
and use the arrow keys. Double-click it or press Enter to reset the width.
**Back to chat** restores the conversation. The page stays loaded when
switching tabs and saving a file. For a server without hot reload, click
**Reload preview**. For a project’s static `index.html`, saving reloads the
preview automatically.

The dropdown keeps up to eight local addresses found or opened during this
project session. Suggestions do not make requests. Opening a folder clears
the list, and restored conversations can supply suggestions again. Use
**Open address in browser** if a server disallows embedding. **Back to project**
returns to the static page or the project’s normal run controls.

## Architecture

| Concern | Original (macOS) | This port |
|---|---|---|
| UI | Cocoa / AppKit | HTML/CSS/TS in a WebView |
| Editor | NSTextView + C syntax engine | CodeMirror 6 |
| File ops | NSFileManager | Rust `std::fs` (`src/fsops.rs`) |
| Claude chat | NSTask | Rust `tokio::process` (`src/chat.rs`) |
| Cloud deploy | NSURLSession + NSTask tar | Rust `reqwest` + `tar`/`flate2` (`src/deploy.rs`) |
| Token storage | Keychain (Security.framework) | `keyring` crate (`src/deploy.rs`) |
| Preferences | NSUserDefaults | JSON in OS config dir (`src/prefs.rs`) |
| Menus | NSMenu | Tauri native menu (`src/lib.rs`) |

## Using LingCodeBaby

Download the installer from [Releases](https://github.com/Xavierhuang/lingcodebaby_windows/releases)
and run it. **Nothing else to install on Windows:** the installer ships Claude Code (`claude.exe`),
and Node.js is not needed. Sign in with a LingCode account (LingModel) or your Claude login.
Linux builds do not bundle Claude Code yet; install it from
[docs.claude.com/claude-code](https://docs.claude.com/claude-code) there.

## Prerequisites (only to build from source)

- [Rust](https://rustup.rs/) (stable)
- [Node.js](https://nodejs.org/) 20+
- Platform build tools: **Windows** — VS Build Tools + WebView2 runtime;
  **macOS** — Xcode CLT; **Linux** — webkit2gtk.
- For the chat panel in a dev build: the [`claude` CLI](https://docs.claude.com/claude-code)
  on PATH (release builds bundle it via `scripts/fetch-claude-windows.ps1`).

## Browser and Windows checks

Run `npm test` with Node 22.18+ for the TypeScript tests. Install Chromium
once with `npx playwright-core install chromium`, then run `npm run test:preview`
and `npm run test:chat`. These checks use a temporary local server, an in-memory
project, a scripted agent and simulated speech. The PDF worker runs locally.

The Windows feature workflow compiles a disposable test build with a copy of
the bundled frontend. Its test module runs inside WebView2 and checks the
composer, microphone consent, local preview, split view, PDF text and a native
file restore. It uses a temporary project and never starts the microphone.
This workflow leaves release signing and publishing untouched.

## Develop / run

```bash
npm ci
npm test               # uses Node's TypeScript support, tested on Node.js 24
npm run build          # type-check and build the frontend
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri dev      # hot-reload dev build
```

## Build a release installer

```bash
npm run tauri build
```

Outputs (Windows) an NSIS `.exe` installer under
`src-tauri/target/release/bundle/`.

## Cloud sign-in (deploy)

Deploy needs a LingCode Cloud access token (`lcat_…`). The app gets one with a
browser **device-flow** — no copy/paste:

1. Click **Deploy**; if no token is saved you get a "Sign in to LingCode Cloud" dialog.
2. Click **Sign in with LingCode** — the app starts a one-time `localhost` listener
   and opens `…/cli-token.html?session=<uuid>&redirect=http://localhost:<port>`.
3. You sign in (or are already signed in) in the browser; the page mints the token
   (`POST /api/account/cli-token`) and redirects it back to the local listener.
4. The token is stored (OS credential store + the project's `.lingcodedeploy.json`),
   so every later deploy is one-click.

A manual "paste a token" fallback (from `…/cli-token.html`) is offered if the
automatic hand-off can't complete.

## Configuration / environment

- `LINGCODE_API_BASE` — override the cloud API base (default `https://lingcode.dev`).
- `LINGCODE_ACCESS_TOKEN` — cloud token if not stored in the OS credential store.
- The `claude` model and sound toggle persist to `prefs.json` in the OS app-config dir.

## Notes on parity

Tracked against `lingcodebaby_mac` (Cocoa/Objective-C).

### At parity

Chat with per-project history (`<project>/.lingcode/chats/`, restored on
folder-open and resumed with `claude --resume`), New Conversation, queued prompts,
chat bubbles, attachments, Codex support, thinking toggle, Stop, sounds, the ask_user
choice chips, model picker (LingModel / Default / Opus / Sonnet / Fable / Haiku),
custom endpoint, personal Anthropic key, LingCode sign-in + Sign Out, onboarding
gate, deploy, Quinny (including `.qn` highlighting and the file-tree actions),
the LingCode Cloud menu (Connect Backend / Open Backend Console), find bar, help
window, and the auto-updater.

### Deliberately different

- The original's portable C syntax engine (`src/syntax/*.c`) is **not** linked;
  CodeMirror provides highlighting. The C engine remains reusable via Rust FFI if
  exact parity is ever needed.
- Token storage on Windows/Linux uses the local credential store, so it is not
  shared with the macOS LingCode app's Keychain entry (that sharing was macOS-only).
- Sign-in uses a one-shot `localhost` listener rather than the Mac's
  `lingcodebaby://` URL scheme; same flow, no scheme registration needed.
- A question arriving while the window is in the background flashes the taskbar
  button instead of badging the dock.

### Remaining differences

- The Windows microphone fills a draft one phrase at a time. Wake phrases and
  spoken replies are still Mac features.
- Word and PDF attachments provide text for chat. Editing and saving back to
  the original Word document is still a Mac feature.
- macOS App Translocation and Keychain revalidation are platform-specific.
