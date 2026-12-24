import { claudeSend, ChatEvent, api, isCodexModel, type ReviewChange } from "./api";
import {
  ChatDoc, foldTurns, outcomeOptions, isTransientError, isMissingSession, silentExitMessage, recapPrompt,
  CONTINUE_PROMPT, RETRY_DELAYS_MS, remoteMessages,
} from "./simple-logic";
import { ChatStore, titleFor } from "./conversations";
import { previewLinks } from "./preview-links";
import { pathKey } from "./file-tabs";
import { Dictation } from "./dictation";
import { renderReply } from "./reply";
import { alertDialog } from "./ui";

/** Row kinds that survive a save/restore round-trip. Mirrors LCBBubbleKind,
 *  plus "status": what the agent says between steps ("Now updating the CSS"). */
type Kind = "user" | "assistant" | "note" | "thinking" | "tool" | "edit" | "status";

interface Entry {
  el: HTMLElement;
  clean: boolean;   // shown even with "Show Claude Thinking" off
  kind: Kind;
  text: string;     // plain text, so the row can be re-rendered on restore
}

/** The Mac SimpleEmptyStateView chips, as prompts or actions. */
const EXPLAIN_PROMPT =
  "Explain what this app does in plain English, for someone who doesn't read code: " +
  "what it's for, its main screens, and what happens when I use each one. Keep it short.";

export class ChatPanel {
  getCwd: () => string | null = () => null;
  onFilesModified: () => void = () => {};
  /** The agent wrote a file — open it in the editor. Mirrors the Mac
   *  ClaudeChatDelegate claudeChat:didWriteFileAtPath: hook. */
  onFileWritten: (path: string) => void = () => {};
  /** Claude asked a multiple-choice question. The Mac app badges the dock so a
   *  backgrounded window still nudges the user; main.ts does the Windows
   *  equivalent (taskbar attention). */
  onAskUser: () => void = () => {};
  getModel: () => string = () => "lingmodel";
  /** Who answers in the transcript: Codex runs its own CLI (codex.rs). */
  private agentName(): string { return isCodexModel(this.getModel()) ? "Codex" : "Claude"; }
  /** The composer's model picker changed. main.ts persists it. */
  onModelChange: (model: string) => void = () => {};
  /** Opens the OpenAI API key prompt (main.ts). */
  onOpenAIKey?: () => void;
  /** Empty-state chips that belong to the window, not the chat. */
  onRunApp: () => void = () => {};
  onPreviewLink: (href: string) => void = () => {};
  onLocalServer: (href: string) => void = () => {};
  onPublish: () => void = () => {};
  onOpenFolder: () => void = () => {};
  /** A turn finished, or a chat was saved — the conversations list and the
   *  Review tab re-read from here. */
  onChatSaved: (doc: ChatDoc) => void = () => {};
  onBusyChange: (busy: boolean) => void = () => {};
  /** Anything in the transcript changed (a row, a streamed token, busy, a
   *  question). Remote access mirrors the chat to lingcode.dev/remote from here. */
  onTranscriptChange: () => void = () => {};
  // Gate a send on required auth (e.g. LingModel needs a LingCode sign-in).
  // Return false to abort the send. Set from main.ts.
  ensureAuth: (model: string) => Promise<boolean> = async () => true;
  playSounds = true;
  private showThinking = false;
  private showAllSteps = false;
  private session: string | null = null;
  private busy = false;
  private interrupted = false;
  /** Stop was pressed; no automatic resume may follow. */
  private stopped = false;
  /** The error the current attempt ended with, if any. */
  private turnError: string | null = null;
  /** Commands and edits so far in this turn, for the thinking line and the
   *  "dropped after step N" note. */
  private turnSteps = 0;
  /** The current attempt printed something (a token, a step, a result). */
  private turnOutput = false;
  /** Wakes a resume backoff early when Stop is pressed. */
  private wakeBackoff: (() => void) | null = null;
  private saveTimer: number | null = null;
  private root: string | null = null;
  private store: ChatStore | null = null;
  private doc: ChatDoc | null = null;
  private openFolds = new Set<number>();
  /** The multiple-choice question on screen, if any (for remote access). */
  private pendingQuestion: { question: string; options: string[] } | null = null;

  private transcript: HTMLElement;
  private emptyEl: HTMLElement;
  private optionsEl: HTMLElement;
  private attachEl: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private modelSelect: HTMLSelectElement;
  private stepsToggle: HTMLInputElement;
  private scrollEl: HTMLElement;
  private jumpBtn: HTMLButtonElement;
  /** Follow new output only while the reader is at the bottom; scrolling up
   *  to read earlier steps stops the follow until they come back down. */
  private pinned = true;
  private followFrame: number | null = null;
  private dotsTimer: number | null = null;
  private thinkingLine: HTMLElement | null = null;
  private thinkStart = 0;
  /** The reply being written, drawn from "delta" events. Never saved: the
   *  whole-block "text"/"result" events that follow are the record. */
  private liveEl: HTMLElement | null = null;
  private liveText = "";
  private entries: Entry[] = [];
  private lastAssistantText = "";
  private lastWrittenPath: string | null = null;
  /** Images/documents saved under <project>/.lingcode/attachments, queued for
   *  the next send. The agent reads them by path with its Read tool. */
  private pendingAttachments: string[] = [];
  private attachmentNames = new Map<string, string>();
  private attaching = new Set<File>();
  private dictation: Dictation;
  private context = 0;
  private currentReview: ReviewChange[] = [];
  private manualWrites = new Set<string>();
  /** Prompts typed while a turn was in flight. Drained one at a time as the
   *  panel goes busy → idle. Mirrors ClaudeChat's pendingPromptQueue. */
  private pendingPrompts: Array<{ text: string; attachments: string[] }> = [];

  constructor(root: HTMLElement) {
    root.innerHTML = `
      <div class="chat-scroll"><div class="chat-column">
        <div class="empty-state" hidden></div>
        <div class="transcript"></div>
        <div class="options"></div>
      </div></div>
      <div class="composer-wrap"><button class="jump-latest" title="Jump to latest" hidden>↓</button><div class="composer-inner">
        <div class="composer">
          <div class="attachments"></div>
          <textarea class="chat-input" placeholder="Plan, search, build anything" rows="1"></textarea>
          <div class="voice-status" role="status"></div>
          <div class="composer-row">
            <input type="file" multiple class="attachment-picker" hidden>
            <button class="attach-button" aria-label="Attach files" title="Attach files, including PDF and Word">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                <path d="M20 12 12 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8"/>
              </svg>Attach
            </button>
            <span class="spacer"></span>
            <button class="dictate" aria-label="Dictate a message" title="Dictate a message" aria-pressed="false" hidden>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>
              </svg>
            </button>
            <button class="send-btn" title="Send">↑</button>
          </div>
        </div>
        <div class="composer-actions">
          <select class="model-select" title="Model"></select>
          <label class="steps-toggle"><input type="checkbox" class="steps"/> Show all steps</label>
        </div>
      </div></div>`;
    this.scrollEl = root.querySelector(".chat-scroll") as HTMLElement;
    this.jumpBtn = root.querySelector(".jump-latest") as HTMLButtonElement;
    this.emptyEl = root.querySelector(".empty-state") as HTMLElement;
    this.transcript = root.querySelector(".transcript") as HTMLElement;
    this.optionsEl = root.querySelector(".options") as HTMLElement;
    this.attachEl = root.querySelector(".attachments") as HTMLElement;
    this.input = root.querySelector(".chat-input") as HTMLTextAreaElement;
    this.sendBtn = root.querySelector(".send-btn") as HTMLButtonElement;
    this.dictation = new Dictation(root, this.input);
    const picker = root.querySelector<HTMLInputElement>(".attachment-picker")!;
    root.querySelector<HTMLButtonElement>(".attach-button")!.onclick = () => {
      if (!this.root) { this.onOpenFolder(); return; }
      picker.click();
    };
    picker.onchange = () => {
      for (const file of Array.from(picker.files ?? [])) void this.attachFile(file);
      picker.value = "";
    };
    this.modelSelect = root.querySelector(".model-select") as HTMLSelectElement;
    this.stepsToggle = root.querySelector(".steps") as HTMLInputElement;
    this.modelSelect.onchange = () => this.onModelChange(this.modelSelect.value);
    this.stepsToggle.onchange = () => this.setShowAllSteps(this.stepsToggle.checked);
    this.scrollEl.addEventListener("scroll", () => {
      const gap = this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
      this.pinned = gap < 24;
      this.jumpBtn.hidden = this.pinned;
    }, { passive: true });
    this.jumpBtn.onclick = () => this.scrollToEnd();

    // Stop takes Send's place while a turn runs (the Mac's stopInComposer).
    this.sendBtn.onclick = () => {
      // Restart the bounce so back-to-back taps each replay it.
      this.sendBtn.classList.remove("bounce");
      void this.sendBtn.offsetWidth;
      this.sendBtn.classList.add("bounce");
      if (this.busy) this.abort(); else this.send();
    };
    this.sendBtn.addEventListener("animationend", () => this.sendBtn.classList.remove("bounce"));
    this.input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(); }
      // Escape clears a pending attachment first (Mac escapeHandler), and only
      // falls through to the field's own handling when there's nothing queued.
      if (e.key === "Escape" && (this.pendingAttachments.length || this.attaching.size)) {
        e.preventDefault();
        this.clearAttachments();
      }
    };
    this.input.oninput = () => {
      this.input.style.height = "auto";
      this.input.style.height = Math.min(this.input.scrollHeight, 160) + "px";
    };
    // Paste a screenshot straight into the composer (Mac imagePasteHandler).
    this.input.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) { e.preventDefault(); this.attachFile(file); }
        }
      }
    });
    // Drag & drop onto the composer.
    const composer = root.querySelector(".composer") as HTMLElement;
    root.addEventListener("dragover", (e) => { e.preventDefault(); composer.classList.add("drop-target"); });
    root.addEventListener("dragleave", () => composer.classList.remove("drop-target"));
    root.addEventListener("drop", (e) => {
      e.preventDefault();
      composer.classList.remove("drop-target");
      for (const file of Array.from(e.dataTransfer?.files ?? [])) this.attachFile(file);
    });

    this.renderEmptyState();
  }

  /** Fill the composer's model picker (Mac OutcomeModelPicker shape). */
  setModelOptions(names: Record<string, string>, current: string) {
    this.modelSelect.innerHTML = "";
    for (const group of outcomeOptions(names)) {
      const parent: HTMLElement = group.label ? Object.assign(document.createElement("optgroup"), { label: group.label }) : this.modelSelect;
      for (const o of group.options) {
        const opt = document.createElement("option");
        opt.value = o.value; opt.textContent = o.label;
        parent.appendChild(opt);
      }
      if (parent !== this.modelSelect) this.modelSelect.appendChild(parent);
    }
    this.modelSelect.value = current;
    if (this.modelSelect.value !== current) { const opt = document.createElement("option"); opt.value = current; opt.textContent = current; this.modelSelect.appendChild(opt); this.modelSelect.value = current; }
  }
  setCurrentModel(model: string) { this.modelSelect.value = model; }

  setShowAllSteps(on: boolean) {
    this.showAllSteps = on;
    this.stepsToggle.checked = on;
    this.applyFolds();
  }
  getShowAllSteps() { return this.showAllSteps; }

  prefill(text: string) { this.input.value = text; this.input.focus(); this.input.setSelectionRange(text.length, text.length); }

  private reviewKey(file: string) {
    return pathKey(/^(?:[a-z]:|[\\/])/i.test(file) ? file : this.root + "/" + file.replace(/^\.[\\/]/, ""));
  }

  editorSaved(path: string) {
    if (this.busy) this.manualWrites.add(this.reviewKey(path));
  }

  hasChange(id: string) { return this.currentReview.some(item => item.id === id); }
  resolveChange(id: string, undo: boolean) {
    const change = this.currentReview.find(item => item.id === id);
    if (change) {
      this.currentReview = this.currentReview.filter(item => item !== change);
      this.postNote((undo ? "Restored " : "Kept changes to ") + change.file);
    }
  }

  /** Live actions only come from this turn's in-memory snapshot. A chat
   *  loaded from disk may display prior diffs but can never authorize a write. */
  editedFiles() {
    const out: Array<{ file: string; diff: string; id?: string }> = [...this.currentReview];
    const seen = new Set(out.map(item => this.reviewKey(item.file)));
    for (const e of [...this.entries].reverse()) {
      if (e.kind !== "edit") continue;
      const nl = e.text.indexOf("\n");
      const head = nl >= 0 ? e.text.slice(0, nl) : e.text;
      const file = head.replace(/^✏️\s*\S+\s*/, "").trim() || "(file)";
      const key = this.reviewKey(file);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file, diff: nl >= 0 ? e.text.slice(nl + 1) : "" });
    }
    return out;
  }

  // ---- project root / persistence -----------------------------------------

  setProjectLoading(loading: boolean) {
    this.input.disabled = this.sendBtn.disabled = loading;
    this.input.closest<HTMLElement>(".composer")!.inert = loading;
  }

  /** Point the panel at a project folder's chat store, or none. */
  setStore(folder: string | null, store: ChatStore | null) {
    if (this.busy) this.abort();
    this.root = folder;
    this.store = store;
    this.doc = null;
    this.session = null;
    this.clearOptions();
    this.resetTranscript();
    this.renderEmptyState();
  }

  /** Show one chat: its rows, and its CLI session id for `--resume`. */
  openChat(doc: ChatDoc) {
    if (this.busy) this.abort();
    this.doc = doc;
    this.session = doc.session ?? null;
    this.openFolds.clear();
    this.clearOptions();
    this.resetTranscript();
    for (const m of doc.messages) this.restoreRow(m);
    this.applyFolds();
    this.renderEmptyState();
    this.scrollToEnd();
  }

  /** Keep the newest output in view, unless the reader scrolled up. */
  private followEnd() {
    if (!this.pinned || this.followFrame !== null) return;
    const origin = this.scrollEl.scrollTop;
    this.followFrame = requestAnimationFrame(() => {
      this.followFrame = null;
      // A scroll event can be delivered after the DOM has already moved.
      // Never yank the reader down in that gap.
      if (Math.abs(this.scrollEl.scrollTop - origin) > 1) return;
      this.scrollToEnd();
    });
  }

  private cancelFollowEnd() {
    if (this.followFrame === null) return;
    cancelAnimationFrame(this.followFrame);
    this.followFrame = null;
  }

  private scrollToEnd() {
    this.cancelFollowEnd();
    this.pinned = true;
    this.jumpBtn.hidden = true;
    this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
  }

  currentChatId(): string | null { return this.doc ? this.doc.id : null; }

  // ---- remote access (lingcode.dev/remote) ---------------------------------

  /** Send a message that came from lingcode.dev/remote, exactly as if typed:
   *  queued while a turn runs, same session, same model. */
  sendExternal(text: string) {
    const t = text.trim();
    if (!t) return;
    if (this.pendingQuestion) this.clearOptions();
    void this.send(t);
  }

  /** The chat in the shape the Mac app sends lingcode.dev/remote
   *  (ClaudeSessionSnapshot): whole state, stable message ids. */
  remoteSnapshot() {
    const messages = remoteMessages(this.entries);
    const firstUser = this.entries.find((e) => e.kind === "user")?.text ?? "";
    return {
      isStreaming: this.busy,
      title: firstUser.slice(0, 60) || "New chat",
      model: this.getModel(),
      messages,
      inFlight: this.liveText ? { role: "assistant", content: [{ type: "text", text: this.liveText }] } : null,
      pendingApproval: null,
      pendingUserInput: this.pendingQuestion
        ? { id: "q", toolUseID: "q", questions: [{ question: this.pendingQuestion.question, header: "", multiSelect: false,
            options: this.pendingQuestion.options.map((label) => ({ label, description: "" })) }] }
        : null,
    };
  }

  hasQuestion() { return !!this.pendingQuestion; }

  private resetTranscript() {
    this.cancelFollowEnd();
    this.context++;
    this.currentReview = [];
    this.dictation.cancel();
    void this.clearAttachments();
    const abandoned = this.pendingPrompts.flatMap(prompt => prompt.attachments);
    this.pendingPrompts = [];
    for (const path of abandoned) void api.attachRemove(path).catch(() => {});
    this.attachmentNames.clear();
    this.refreshAttachmentBar();
    this.transcript.innerHTML = "";
    this.entries = [];
    this.endLive();
    this.onTranscriptChange();
  }

  private scheduleSave() {
    if (this.saveTimer !== null) return;
    this.saveTimer = window.setTimeout(() => { this.saveTimer = null; void this.saveHistory(); }, 1500);
  }

  private async saveHistory() {
    if (this.saveTimer !== null) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (!this.store || !this.doc || !this.entries.length) return;
    const doc: ChatDoc = {
      ...this.doc,
      session: this.session,
      model: this.getModel(),
      updatedAt: Date.now(),
      messages: this.entries.map((e) => ({ kind: e.kind, text: e.text, clean: e.clean })),
    };
    doc.title = titleFor(doc);
    this.doc = doc;
    try { await this.store.save(doc); } catch { /* a failed save must never break the chat */ }
    this.onChatSaved(doc);
  }

  private restoreRow(m: { kind: string; text: string; clean?: boolean }) {
    const kind = (m.kind || "note") as Kind;
    const role = kind === "user" ? "You" : kind === "assistant" ? "Claude" : undefined;
    this.append(m.text ?? "", kind, m.clean !== false, role, false);
  }

  private renderEmptyState() {
    const show = this.entries.length === 0;
    this.emptyEl.hidden = !show;
    if (!show) return;
    if (!this.root) {
      this.emptyEl.innerHTML = `<div class="no-project"><h1>Open a project to start</h1><span>Pick a folder and this becomes its chat.</span><button class="btn primary open">Open folder…</button></div>`;
      (this.emptyEl.querySelector(".open") as HTMLButtonElement).onclick = () => this.onOpenFolder();
      return;
    }
    this.emptyEl.innerHTML = `
      <h1>What should we work on?</h1>
      <div class="status">Ask for a change, or pick a starting point.</div>
      <div class="empty-grid">
        <button class="empty-chip" data-chip="run"><b>Run the app</b><span>Open the preview</span></button>
        <button class="empty-chip" data-chip="change"><b>Change something I see</b><span>Describe what to change</span></button>
        <button class="empty-chip" data-chip="publish"><b>Ship next version</b><span>Put it online with LingCode Cloud</span></button>
        <button class="empty-chip" data-chip="explain"><b>Explain my app</b><span>Plain-English tour of what it does</span></button>
      </div>`;
    this.emptyEl.querySelectorAll<HTMLButtonElement>("[data-chip]").forEach((b) => {
      b.onclick = () => {
        switch (b.dataset.chip) {
          case "run": this.onRunApp(); break;
          case "change": this.prefill("Change the "); break;
          case "publish": this.onPublish(); break;
          case "explain": void this.send(EXPLAIN_PROMPT); break;
        }
      };
    });
  }

  /** Fold each finished turn's steps behind one summary line (Mac TranscriptTurnSummary). */
  private applyFolds() {
    this.transcript.querySelectorAll(".turn-summary").forEach((el) => el.remove());
    for (const e of this.entries) e.el.style.display = this.isShown(e.kind, e.clean) ? "" : "none";
    if (this.showAllSteps) return;
    const folds = foldTurns(this.entries.map((e) => ({ kind: e.kind, text: e.text })));
    for (const f of folds) {
      const open = this.openFolds.has(f.start);
      const summary = document.createElement("button");
      summary.className = "turn-summary";
      summary.textContent = (open ? "▾ " : "▸ ") + f.summary;
      summary.title = open ? "Hide steps" : "Show steps";
      summary.onclick = () => { if (open) this.openFolds.delete(f.start); else this.openFolds.add(f.start); this.applyFolds(); };
      this.transcript.insertBefore(summary, this.entries[f.start].el);
      if (!open) for (let i = f.start; i <= f.end; i++) this.entries[i].el.style.display = "none";
    }
  }

  // ---- transcript ---------------------------------------------------------

  /** Commands and status lines always show, so a turn can be watched and
   *  stopped as it goes; only the model's raw reasoning waits for
   *  View → Show Claude Thinking. Finished turns fold in applyFolds. */
  private isShown(kind: Kind, clean: boolean) {
    return clean || kind === "tool" || kind === "status" || this.showThinking;
  }

  postNote(text: string) {
    this.append(text, "note", true);
  }

  setShowThinking(on: boolean) {
    this.showThinking = on;
    this.applyFolds();
  }

  isBusy() { return this.busy; }

  /** Render one row. `text` is kept verbatim so the row survives a save/restore
   *  round-trip; the HTML is derived from it per kind. */
  private append(text: string, kind: Kind, clean: boolean, role?: string, live = true, pop = live) {
    const el = document.createElement("div");
    el.className = "msg " + kind;
    if (role) {
      const r = document.createElement("span");
      r.className = "role";
      r.textContent = role;
      el.appendChild(r);
    }
    if (kind === "edit") {
      el.appendChild(renderDiff(text));
    } else if (kind === "assistant" || kind === "status") {
      el.appendChild(renderReply(text, this.onPreviewLink, this.onLocalServer));
    } else if (kind === "tool") {
      for (const link of previewLinks(text)) if (link.local) this.onLocalServer(link.href);
      el.appendChild(document.createTextNode(text));
    } else {
      el.appendChild(document.createTextNode(text));
    }
    el.style.display = this.isShown(kind, clean) ? "" : "none";
    this.transcript.insertBefore(el, this.dotsAnchor());
    this.entries.push({ el, clean, kind, text });
    // Keep the chat file current while a turn runs, so a crash or a dropped
    // connection never loses how far it got.
    if (live && this.busy) this.scheduleSave();
    if (live) {
      // Only live, visible rows pop in; a restored history appears at rest.
      if (pop && el.style.display !== "none") {
        el.classList.add("pop");
        el.addEventListener("animationend", () => el.classList.remove("pop"), { once: true });
      }
      this.emptyEl.hidden = true;
      // The user's own message always brings the view back down.
      if (kind === "user") this.scrollToEnd(); else this.followEnd();
    }
    this.onTranscriptChange();
  }

  // ---- attachments --------------------------------------------------------

  /** Save a pasted/dropped file under <project>/.lingcode/attachments and queue
   *  it for the next send. Mirrors attachImagePNG: / attachDocumentAtURL:. */
  private async attachFile(file: File) {
    if (this.input.disabled) return;
    if (!this.root) {
      this.postNote("Open a folder first, then paste or drop a file.");
      return;
    }
    if (!file.size || file.size > 15 * 1024 * 1024) {
      this.postNote(file.size ? "Choose a file of 15 MiB or less." : "This file is empty.");
      return;
    }
    const folder = this.root;
    const pending = this.attaching;
    pending.add(file);
    this.refreshAttachmentBar();
    try {
      let buf = await file.arrayBuffer();
      let ext = file.name.match(/\.([a-z0-9]{1,16})$/i)?.[1].toLowerCase() ?? (file.type.startsWith("image/") ? "png" : "txt");
      if (ext === "pdf" || file.type === "application/pdf") {
        const { extractPdf } = await import("./pdf-text");
        buf = await extractPdf(buf);
        ext = "txt";
      }
      if (pending !== this.attaching) return;
      const path = await api.attachSave(folder, toBase64(buf), ext);
      if (pending !== this.attaching) {
        await api.attachRemove(path).catch(() => {});
        return;
      }
      this.attachmentNames.set(path, file.name);
      this.pendingAttachments.push(path);
    } catch (e) {
      if (pending === this.attaching) this.postNote("Couldn't attach " + file.name + ". " + String(e));
    } finally {
      pending.delete(file);
      if (pending === this.attaching) this.refreshAttachmentBar();
    }
  }

  private async clearAttachments() {
    this.attaching = new Set();
    const paths = this.pendingAttachments;
    this.pendingAttachments = [];
    this.refreshAttachmentBar();
    for (const p of paths) {
      this.attachmentNames.delete(p);
      try { await api.attachRemove(p); } catch { /* best-effort */ }
    }
  }

  private refreshAttachmentBar() {
    this.attachEl.innerHTML = "";
    this.sendBtn.disabled = !this.busy && !!this.attaching.size;
    for (const file of this.attaching) {
      const progress = document.createElement("span");
      progress.className = "attach-chip";
      progress.textContent = "Reading " + file.name + "…";
      this.attachEl.append(progress);
    }
    // Queued prompts first — one chip each with its own ✕, so a single mistake
    // can be dropped without clearing the whole queue.
    this.pendingPrompts.forEach((entry, i) => {
      const preview = entry.text.length > 22 ? entry.text.slice(0, 22) + "…" : entry.text;
      const label = preview || `📎 ${entry.attachments.length} file(s)`;
      const chip = document.createElement("button");
      chip.className = "attach-chip queued";
      chip.textContent = `⏳ ${label}${entry.attachments.length && preview ? ` 📎${entry.attachments.length}` : ""}  ✕`;
      chip.title = "Remove this queued prompt";
      chip.onclick = async () => {
        this.pendingPrompts.splice(i, 1);
        this.refreshAttachmentBar();
        for (const p of entry.attachments) {
          try { await api.attachRemove(p); } catch { /* best-effort */ }
        }
      };
      this.attachEl.appendChild(chip);
    });
    // "Clear all" only earns its space once the queue is long enough.
    if (this.pendingPrompts.length >= 3) {
      const clearAll = document.createElement("button");
      clearAll.className = "attach-chip queued";
      clearAll.textContent = "Clear all  ✕";
      clearAll.title = "Drop every queued prompt";
      clearAll.onclick = async () => {
        const dropped = this.pendingPrompts;
        this.pendingPrompts = [];
        this.refreshAttachmentBar();
        for (const e of dropped) {
          for (const p of e.attachments) {
            try { await api.attachRemove(p); } catch { /* best-effort */ }
          }
        }
      };
      this.attachEl.appendChild(clearAll);
    }
    this.pendingAttachments.forEach(path => {
      const chip = document.createElement("button");
      chip.className = "attach-chip";
      const name = this.attachmentNames.get(path) ?? "Attachment";
      chip.textContent = name + "  ×";
      chip.title = "Remove " + name;
      chip.setAttribute("aria-label", chip.title);
      chip.onclick = async () => {
        this.attachmentNames.delete(path);
        this.pendingAttachments = this.pendingAttachments.filter((p) => p !== path);
        this.refreshAttachmentBar();
        try { await api.attachRemove(path); } catch { /* best-effort */ }
      };
      this.attachEl.appendChild(chip);
    });
  }

  // ---- turn ---------------------------------------------------------------

  /** `agentPrompt`, when given, is what the agent receives in place of the
   *  echoed `prefill` (Continue, a fresh-session recap). */
  private async send(prefill?: string, agentPrompt?: string, queuedFiles?: string[]) {
    if (this.input.disabled) return;
    if (!queuedFiles && this.attaching.size) { this.postNote("Wait for your attachment to finish loading."); return; }
    const message = prefill ?? this.input.value.trim();
    const attachments = queuedFiles ?? this.pendingAttachments;
    if (!message && !attachments.length) return;
    if (!queuedFiles) this.dictation.cancel();
    // Typing while a turn runs queues the prompt instead of dropping it; the
    // queue drains one entry per busy → idle transition.
    if (this.busy) {
      this.pendingPrompts.push({ text: message, attachments });
      for (const path of attachments) this.attachmentNames.delete(path);
      this.pendingAttachments = [];
      this.input.value = "";
      this.input.style.height = "auto";
      this.refreshAttachmentBar();
      return;
    }
    const cwd = this.getCwd();
    if (!cwd || !this.store) {
      this.onOpenFolder();
      return;
    }
    if (!this.doc) this.doc = this.store.create();

    // Gate before echoing the message — e.g. LingModel requires a LingCode
    // sign-in; this may open the sign-in flow. Abort silently if it fails/cancels.
    const context = this.context;
    if (!(await this.ensureAuth(this.getModel())) || context !== this.context || this.busy) return;

    this.clearOptions();
    const echo = attachments.length
      ? `${message}${message ? "  " : ""}📎 ${attachments.length}`
      : message;
    this.append(echo, "user", true, "You");
    // The queue is consumed by this turn; don't delete the files — the agent
    // reads them by path while the turn runs.
    if (!queuedFiles) {
      for (const path of attachments) this.attachmentNames.delete(path);
      this.pendingAttachments = [];
      this.input.value = "";
      this.input.style.height = "auto";
    }
    this.refreshAttachmentBar();
    this.setBusy(true);
    this.interrupted = false;
    this.stopped = false;
    this.turnSteps = 0;
    this.lastAssistantText = "";
    this.lastWrittenPath = null;
    this.startThinkingLine();
    this.currentReview = [];
    this.manualWrites.clear();
    const reported = new Set<string>();
    const turn = await api.reviewBegin(cwd).catch(() => null);

    try {
      if (this.stopped || context !== this.context) return;
      // A dropped connection resumes the same CLI session a few times on its
      // own; everything the agent already did is in that session.
      let prompt = agentPrompt ?? message;
      let files = attachments;
      let triedFresh = false;
      for (let attempt = 0; ; attempt++) {
        this.turnError = null;
        this.turnOutput = false;
        try {
          await claudeSend(
            { message: prompt, cwd, model: this.getModel(), resume: this.session, attachments: files },
            (e) => {
              if (context !== this.context) return;
              const file = e.kind === "edit" ? (e.input?.file_path ?? e.input?.path)
                : e.kind === "tool" ? e.changedFile : null;
              if (typeof file === "string" && file) reported.add(file);
              this.handleEvent(e);
            }
          );
        } catch (err) {
          this.turnError = String(err);
        }
        const err = this.turnError;
        if (err === null || this.stopped) break;
        if (isMissingSession(err) && this.session && !triedFresh) {
          // The saved session is gone or unreadable; keep the chat going in a
          // new one rather than leaving it dead.
          triedFresh = true;
          this.append("Couldn't reopen this chat's earlier session — continuing in a fresh one, with a summary of the conversation so far.", "note", true);
          this.session = null;
          prompt = this.freshPrompt(agentPrompt ?? message);
          files = attachments;
          attempt--;
          continue;
        }
        if (!isTransientError(err)) {
          this.append(`${this.agentName()} error: ${err}`, "note", true);
          if (isCodexModel(this.getModel())) this.offerCodexSetup(err);
          // Nothing came back at all: the session itself may be the problem.
          if (!this.turnOutput && this.session) this.offerRecovery(agentPrompt ?? message);
          break;
        }
        if (attempt >= RETRY_DELAYS_MS.length) {
          this.append(`${this.agentName()} error: ${err}\nStill can't reach the model after ${attempt} tries. Everything up to step ${this.turnSteps} is kept — press Continue to pick up from there.`, "note", true);
          this.offerContinue(agentPrompt ?? message);
          break;
        }
        this.append(`Connection dropped after step ${this.turnSteps} (${shortError(err)}) — resuming automatically (${attempt + 1}/${RETRY_DELAYS_MS.length})…`, "note", true);
        await this.backoff(RETRY_DELAYS_MS[attempt]);
        if (this.stopped) break;
        // Without a session nothing ran yet, so the original request is resent.
        if (this.session) { prompt = CONTINUE_PROMPT; files = []; }
      }
    } finally {
      this.endLive();
      this.stopThinkingLine();
      const changes = turn ? await api.reviewFinish(turn, [...reported]).catch(() => []) : [];
      if (context === this.context) {
        this.currentReview = changes.filter(item => !this.manualWrites.has(this.reviewKey(item.file)));
        this.applyFolds();
        await this.saveHistory();
      }
      this.setBusy(false);
      if (context === this.context) {
        this.onFilesModified();
        if (this.lastWrittenPath) this.onFileWritten(this.lastWrittenPath);
      }
      this.drainPromptQueueIfIdle();
    }
  }

  /** Fire the next queued prompt. Held back while a question is on screen —
   *  the queued text would be read as the answer to it. */
  private drainPromptQueueIfIdle() {
    if (this.busy || !this.pendingPrompts.length) return;
    if (this.optionsEl.childElementCount > 0) return;
    const next = this.pendingPrompts.shift()!;
    this.refreshAttachmentBar();
    // Go through the same path a live click takes, so the transcript, thinking
    // indicator and CLI invocation are identical.
    // A newer, unsent draft (and its files) stays in the composer.
    void this.send(next.text, undefined, next.attachments);
  }

  /** Wait before a resume; Stop wakes it early. */
  private backoff(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = window.setTimeout(() => { this.wakeBackoff = null; resolve(); }, ms);
      this.wakeBackoff = () => { clearTimeout(t); this.wakeBackoff = null; resolve(); };
    });
  }

  /** The automatic resumes gave up: continue the same session, or (when the
   *  session itself keeps failing) a fresh one. */
  private offerContinue(request: string) {
    this.clearOptions();
    this.addChip("Continue", true, () => void this.send("Continue", CONTINUE_PROMPT));
    if (this.session) this.addFreshChip(request);
  }

  /** A turn failed before any output, with a saved session in play: retry
   *  it, or carry on in a fresh session seeded with the chat so far. */
  private offerRecovery(request: string) {
    this.clearOptions();
    this.addChip("Try again", true, () => void this.send("Try again", request));
    this.addFreshChip(request);
  }

  /** Codex isn't installed or signed in: one click opens the console for it. */
  private offerCodexSetup(err: string) {
    if (/isn't installed/.test(err)) {
      this.addChip("Install Codex", true, () => void api.codexInstall().then(alertDialog, (e) => alertDialog(String(e))));
    } else if (/needs your OpenAI API key/.test(err)) {
      this.addChip("Set OpenAI API Key", true, () => this.onOpenAIKey?.());
    } else if (/isn't signed in|API key/.test(err)) {
      this.addChip("Sign in with ChatGPT", true, () => void api.codexLogin().then(alertDialog, (e) => alertDialog(String(e))));
    }
  }

  private addFreshChip(request: string) {
    this.addChip("Continue in a fresh session", false, () => {
      this.session = null;
      void this.send("Continue in a fresh session", this.freshPrompt(request));
    });
  }

  private addChip(label: string, primary: boolean, run: () => void) {
    const btn = document.createElement("button");
    btn.className = primary ? "opt continue" : "opt";
    btn.textContent = label;
    btn.onclick = () => { this.clearOptions(); run(); };
    this.optionsEl.appendChild(btn);
  }

  /** The request, prefixed with this chat's questions and answers (minus the
   *  row that echoes the request itself). */
  private freshPrompt(request: string): string {
    const rows = this.entries.map((e) => ({ kind: e.kind, text: e.text }));
    const lastUser = rows.map((r) => r.kind).lastIndexOf("user");
    return recapPrompt(lastUser >= 0 ? rows.slice(0, lastUser) : rows, request);
  }

  private handleEvent(e: ChatEvent) {
    const errorOnly = e.kind === "result" && e.is_error;
    if (e.kind !== "session" && e.kind !== "done" && e.kind !== "awaiting" && !errorOnly) this.turnOutput = true;
    switch (e.kind) {
      case "session": this.session = e.id; break;
      case "delta":
        this.streamDelta(e.text);
        break;
      case "thinking":
        this.endLive();
        this.append(`🧠 ${e.text}`, "thinking", false);
        break;
      case "text":
        // The streamed row becomes a status line in place; if it turns out to
        // be the final answer, "result" promotes it.
        this.lastAssistantText = e.text;
        this.endLive();
        this.append(e.text, "status", false, undefined, true, false);
        break;
      case "tool":
        this.endLive();
        this.turnSteps++;
        if (e.changedFile) {
          this.append("✏️ " + e.name + " " + e.changedFile + "\n" + e.name + " by Codex", "edit", true);
          if (e.name !== "Deleted") this.lastWrittenPath = e.changedFile;
        } else {
          this.append(`🔧 ${e.name} ${e.detail}`, "tool", false);
        }
        break;
      case "edit": {
        this.endLive();
        this.turnSteps++;
        const file = e.input?.file_path || e.input?.path;
        if (typeof file === "string" && file) this.lastWrittenPath = file;
        this.append(this.renderEdit(e.name, e.input), "edit", true);
        break;
      }
      case "ask_user":
        this.endLive();
        this.stopThinkingLine();
        this.showOptions(e.question, e.options);
        if (this.playSounds) beep(880);
        this.onAskUser();
        break;
      case "result": {
        this.endLive();
        if (e.is_error) {
          // send() decides: resume on a dropped connection, or show it.
          this.turnError = e.text || "Unknown error";
          break;
        }
        const last = this.lastAssistantText.trim();
        const answer = e.text && e.text.trim() ? e.text : this.lastAssistantText;
        // The final answer replaces its own status line rather than repeating it.
        const tail = this.entries[this.entries.length - 1];
        const promote = !!tail && tail.kind === "status" && tail.text.trim() === answer.trim();
        if (promote) { tail.el.remove(); this.entries.pop(); }
        if (answer.trim()) this.append(answer, "assistant", true, this.agentName(), true, !promote && answer.trim() !== last);
        break;
      }
      case "awaiting":
        this.interrupted = true;
        break;
      case "done":
        if (!this.interrupted && !this.turnError && this.playSounds) beep(660);
        // A turn that printed nothing must still say why, or the chat looks
        // dead: "Thinking…" just vanishes.
        if (!this.turnOutput && !this.stopped && this.turnError === null) {
          this.turnError = silentExitMessage(e.stderr, e.code);
        }
        break;
    }
  }

  /** Build the plain-text diff body for an Edit/Write/MultiEdit tool call. The
   *  row is stored as this text and coloured per line at render time, so it
   *  looks the same after a restore. */
  private renderEdit(name: string, input: any): string {
    const file = input?.file_path || input?.path || "";
    let lines: string[] = [`✏️ ${name} ${file}`];
    const pushDiff = (oldS: string, newS: string) => {
      for (const l of String(oldS ?? "").split("\n")) lines.push(`- ${l}`);
      for (const l of String(newS ?? "").split("\n")) lines.push(`+ ${l}`);
    };
    if (name === "Write") {
      for (const l of String(input?.content ?? "").split("\n")) lines.push(`+ ${l}`);
    } else if (name === "MultiEdit" && Array.isArray(input?.edits)) {
      for (const ed of input.edits) pushDiff(ed.old_string, ed.new_string);
    } else {
      pushDiff(input?.old_string, input?.new_string);
    }
    if (lines.length > 81) { lines = lines.slice(0, 81); lines.push("…"); }
    return lines.join("\n");
  }

  private showOptions(question: string, options: string[]) {
    this.append(question, "assistant", true, this.agentName());
    this.clearOptions();
    this.pendingQuestion = { question, options };
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.className = "opt";
      btn.textContent = opt;
      btn.onclick = () => { this.clearOptions(); this.send(opt); };
      this.optionsEl.appendChild(btn);
    }
  }

  private clearOptions() {
    this.optionsEl.innerHTML = "";
    if (this.pendingQuestion) { this.pendingQuestion = null; this.onTranscriptChange(); }
  }

  private setBusy(b: boolean) {
    this.busy = b;
    this.sendBtn.disabled = !b && !!this.attaching.size;
    this.sendBtn.textContent = b ? "■" : "↑";
    this.sendBtn.title = b ? "Stop" : "Send";
    this.sendBtn.classList.toggle("stop", b);
    this.onBusyChange(b);
    this.onTranscriptChange();
  }

  abort() {
    if (!this.busy) return;
    this.stopped = true;
    this.wakeBackoff?.();
    api.claudeAbort();
    this.append("Stopped. Type a correction and send it — the agent continues in the same session, with everything done so far.", "note", true);
    this.input.focus();
  }

  /** Grow the live reply by one token chunk. It sits above the thinking dots,
   *  so the dots keep running under the text while the turn continues. */
  private streamDelta(chunk: string) {
    if (!this.liveEl) {
      this.liveEl = document.createElement("div");
      this.liveEl.className = "msg assistant streaming pop";
      this.liveEl.addEventListener("animationend", (ev) => {
        if (ev.animationName === "lcb-pop") this.liveEl?.classList.remove("pop");
      });
      this.transcript.insertBefore(this.liveEl, this.dotsAnchor());
      this.emptyEl.hidden = true;
      this.liveText = "";
    }
    this.liveText += chunk;
    this.liveEl.textContent = this.liveText;
    this.onTranscriptChange();
    this.followEnd();
  }

  /** The thinking indicator stays the last row (Mac pins it to the bottom of
   *  the stack), so new rows go in above it. */
  private dotsAnchor(): Node | null {
    return this.thinkingLine?.parentNode === this.transcript ? this.thinkingLine : null;
  }

  private endLive() {
    this.liveEl?.remove();
    this.liveEl = null;
    this.liveText = "";
  }

  private startThinkingLine() {
    this.thinkStart = Date.now();
    this.thinkingLine = document.createElement("div");
    this.thinkingLine.className = "thinking-line";
    const dots = document.createElement("span");
    dots.className = "thinking-dots";
    for (let i = 0; i < 3; i++) dots.appendChild(document.createElement("span"));
    const label = document.createElement("span");
    this.thinkingLine.append(dots, label);
    this.transcript.appendChild(this.thinkingLine);
    const tick = () => {
      if (!this.thinkingLine) return;
      const s = Math.floor((Date.now() - this.thinkStart) / 1000);
      const steps = this.turnSteps ? ` · step ${this.turnSteps}` : "";
      label.textContent = (s > 0 ? `Thinking… ${s}s` : "Thinking…") + steps;
      this.followEnd();
    };
    tick();
    this.dotsTimer = window.setInterval(tick, 400);
  }

  private stopThinkingLine() {
    if (this.dotsTimer) { clearInterval(this.dotsTimer); this.dotsTimer = null; }
    this.thinkingLine?.remove();
    this.thinkingLine = null;
  }
}

/** The gist of a CLI error for a one-line note ("ECONNRESET", "529"). */
function shortError(text: string): string {
  const m = text.match(/\bE[A-Z]{4,}\b/) || text.match(/\b(429|5\d\d)\b|socket hang up|stream ended early|overloaded/i);
  return m ? m[0] : "network error";
}

/** Colour a stored diff body per line (`+` added, `-` removed, header cyan). */
function renderDiff(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  text.split("\n").forEach((line, i) => {
    const span = document.createElement("span");
    span.className = i === 0 ? "file" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    span.textContent = line;
    frag.appendChild(span);
    frag.appendChild(document.createTextNode("\n"));
  });
  return frag;
}

/** ArrayBuffer → standard base64, chunked so a big screenshot doesn't blow the
 *  argument limit of String.fromCharCode. */
function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

let audioCtx: AudioContext | null = null;
function beep(freq: number) {
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = freq;
    o.connect(g); g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0.06, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.18);
    o.start(); o.stop(audioCtx.currentTime + 0.18);
  } catch { /* ignore */ }
}
