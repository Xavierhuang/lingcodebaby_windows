import { EditorView } from "@codemirror/view";
import { findNext, findPrevious, gotoLine, openSearchPanel } from "@codemirror/search";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { languageName, setEditorTheme } from "./editor";
import { FileTabs, type FileTab } from "./file-tabs";
import { alertDialog, choiceDialog } from "./ui";

// One view for the panel and full editor. FileTab owns everything that should
// survive switching away, including CodeMirror's undo history and selection.
export class FilesEditor {
  onSaved: (path: string) => void = () => {};
  onDirtyChange: () => void = () => {};
  onSelection: (path: string) => void = () => {};
  private tabs = new FileTabs();
  private mounted = this.tabs.active;
  private view: EditorView;
  private strip: HTMLElement;
  private position: HTMLButtonElement;
  private language: HTMLElement;
  private saveButton: HTMLButtonElement;
  private conflict: HTMLElement;
  private dark: boolean;
  private prompting = false;

  constructor(host: HTMLElement, dark: boolean) {
    this.dark = dark;
    host.innerHTML = `
      <div class="file-head">
        <div class="file-tabs" role="group" aria-label="Open files"></div>
        <button class="file-action find-file" title="Find in file (Ctrl+F)">Find</button>
        <button class="file-action save-file" title="Save file (Ctrl+S)">Save</button>
      </div>
      <div class="file-conflict" role="status" hidden>
        <span>File changed on disk. Your edits are still here.</span>
        <button class="file-action reload-file">Reload</button>
      </div>
      <div class="cm-host"></div>
      <div class="file-status">
        <button class="file-action position" title="Go to line (Ctrl+Alt+G)"></button>
        <span class="file-language"></span>
      </div>`;
    this.strip = host.querySelector(".file-tabs")!;
    this.strip.onwheel = e => {
      if (!e.deltaX && e.deltaY) this.strip.scrollLeft += e.deltaY;
    };
    this.position = host.querySelector(".position")!;
    this.language = host.querySelector(".file-language")!;
    this.saveButton = host.querySelector(".save-file")!;
    this.conflict = host.querySelector(".file-conflict")!;
    this.view = new EditorView({
      parent: host.querySelector(".cm-host")!,
      state: this.mounted.state,
      dispatchTransactions: (transactions, view) => {
        const tab = this.mounted;
        const wasDirty = tab.dirty;
        view.update(transactions);
        tab.state = view.state;
        if (tab.dirty !== wasDirty) this.renderTabs();
        this.updatePosition();
      },
    });
    this.setDark(dark);
    this.position.onclick = () => gotoLine(this.view);
    this.saveButton.onclick = () => void this.save();
    host.querySelector<HTMLButtonElement>(".find-file")!.onclick = () => this.find();
    host.querySelector<HTMLButtonElement>(".reload-file")!.onclick = () => void this.reload();
    this.renderTabs();
  }

  get dirty() { return this.tabs.items.some(t => t.dirty); }
  get editing() { return this.view.hasFocus || this.tabs.active.dirty; }

  setDark(dark: boolean) {
    this.dark = dark;
    this.view.dispatch({ effects: setEditorTheme(dark) });
  }

  find(direction = 0) {
    if (direction) (direction > 0 ? findNext : findPrevious)(this.view);
    else openSearchPanel(this.view);
  }

  private updatePosition() {
    const { doc, selection } = this.view.state;
    const line = doc.lineAt(selection.main.head);
    this.position.textContent = `Ln ${line.number}, Col ${selection.main.head - line.from + 1}`;
  }

  private renderTabs() {
    const { items, active } = this.tabs;
    this.strip.replaceChildren();
    for (const tab of items) {
      const row = document.createElement("div");
      row.className = "file-tab" + (tab === active ? " current" : "");
      const select = document.createElement("button");
      select.className = "file-select";
      const duplicate = items.some(t => t !== tab && t.name === tab.name);
      const label = duplicate ? tab.path.split(/[\\/]/).slice(-2).join("/") : tab.name;
      select.textContent = (tab.dirty ? "● " : "") + label;
      select.title = tab.path || label;
      select.setAttribute("aria-pressed", String(tab === active));
      select.setAttribute("aria-label", label + (tab.dirty ? ", unsaved" : ""));
      select.onclick = () => this.select(tab);
      row.append(select);
      if (tab.path || tab.dirty) {
        const close = document.createElement("button");
        close.className = "file-close";
        close.title = "Close " + label;
        close.setAttribute("aria-label", close.title);
        close.textContent = "×";
        close.onclick = () => void this.close(tab);
        row.append(close);
      }
      this.strip.append(row);
    }
    this.strip.querySelector(".current")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.saveButton.disabled = !active.dirty || active.saving;
    this.conflict.hidden = !active.conflict;
    this.language.textContent = languageName(active.path) + (active.eol === "\r\n" ? "  ·  CRLF" : "  ·  LF");
    this.onDirtyChange();
  }

  private show(focus = false) {
    const next = this.tabs.active;
    if (next !== this.mounted || next.state !== this.view.state) {
      this.mounted.scrollTop = this.view.scrollDOM.scrollTop;
      this.mounted = next;
      this.view.setState(next.state);
      this.setDark(this.dark);
      this.view.scrollDOM.scrollTop = next.scrollTop;
    }
    this.renderTabs();
    this.onSelection(next.path);
    if (focus) this.view.focus();
  }

  private select(tab: FileTab) {
    this.tabs.select(tab);
    this.show(true);
    void this.refresh([tab]);
  }

  cycle(direction: number) {
    const { items, active } = this.tabs;
    this.select(items[(items.indexOf(active) + direction + items.length) % items.length]);
  }

  async open(path: string, focus = true) {
    try {
      const existing = this.tabs.find(path);
      const tab = await this.tabs.open(path, api.readFile);
      if (!tab) return;
      this.show(focus);
      if (existing) void this.refresh([tab]);
    } catch (e) {
      await alertDialog("Couldn't open file: " + String(e));
    }
  }

  async refresh(tabs = this.tabs.items) {
    await Promise.all(tabs.map(async tab => {
      const { state, conflict, dirty } = tab;
      try { await tab.readChanges(api.readFile); }
      catch { return; } // Keep the buffer if an agent removed the file. Save rechecks it.
      // Install an updated active state before the next keystroke, even
      // when reads for other tabs are still pending.
      if (tab === this.tabs.active && (state !== tab.state || conflict !== tab.conflict)) this.show();
      else if (dirty !== tab.dirty) this.renderTabs();
    }));
  }

  private async reload() {
    const tab = this.tabs.active;
    if (tab.dirty && await choiceDialog(`Discard your edits to ${tab.name} and load the disk version?`, ["Reload", "Cancel"]) !== 0) return;
    try {
      await tab.readChanges(api.readFile, true);
      this.show();
    } catch (e) {
      await alertDialog("Couldn't reload file: " + String(e));
    }
  }

  async save(tab = this.tabs.active): Promise<boolean> {
    if (tab.saving) return false;
    if (!tab.dirty && tab.path) return true;
    try {
      const path = tab.path || await save({ title: "Save As" });
      if (!path) return false;
      const existing = this.tabs.find(path);
      if (existing && existing !== tab) {
        await alertDialog("That file is open in another tab. Choose a different name.");
        return false;
      }
      let result = await tab.save(path, api);
      if (result === "conflict") {
        this.renderTabs();
        const choice = await choiceDialog(
          `${path} changed on disk. Overwriting it will replace those changes with your edits.`,
          ["Overwrite", "Cancel"],
        );
        if (choice !== 0) return false;
        result = await tab.save(path, api, true);
        if (result === "conflict") await alertDialog("The file changed again. Review the latest changes before saving.");
      }
      if (result !== "saved") return false;
      this.show();
      this.onSaved(path);
      return !tab.dirty;
    } catch (e) {
      this.renderTabs();
      await alertDialog("Couldn't save " + tab.name + ": " + String(e));
      return false;
    }
  }

  // Ask once for a folder/window close. Never discard any of the other
  // buffers if a Save As is cancelled or one of the writes fails.
  async canClose(tabs = this.tabs.items) {
    if (this.prompting || tabs.some(t => t.saving)) return false;
    const dirty = tabs.filter(t => t.dirty);
    if (!dirty.length) return true;
    this.prompting = true;
    try {
      const name = dirty.length === 1 ? dirty[0].path || "Untitled" : dirty.length + " files";
      const choice = await choiceDialog(`Save changes to ${name} before closing?`,
        ["Discard", "Cancel", dirty.length > 1 ? "Save all" : "Save"]);
      if (choice === 0) return true;
      if (choice !== 2) return false;
      for (const tab of dirty) if (!await this.save(tab)) return false;
      return !tabs.some(t => t.dirty);
    } finally {
      this.prompting = false;
    }
  }

  async close(tab = this.tabs.active) {
    if (!await this.canClose([tab])) return;
    this.tabs.remove(tab);
    this.show(true);
  }

  reset() {
    this.tabs.reset();
    this.show();
  }

  rename(from: string, to: string) {
    this.tabs.rename(from, to);
    this.show();
  }

  canTrash(path: string) {
    return !this.tabs.under(path).some(t => t.dirty || t.saving);
  }

  trashed(path: string) {
    for (const tab of this.tabs.under(path)) if (!tab.dirty) this.tabs.remove(tab);
    this.show();
  }
}
