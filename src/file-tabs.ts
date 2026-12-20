import type { EditorState, Text } from "@codemirror/state";
import { createEditorState, setEditorLanguage } from "./editor.ts";

// Dialogs return backslashes, the Rust tree returns forward slashes. Keep
// POSIX paths case-sensitive when the same app runs on Linux.
export function pathKey(path: string) {
  const slash = path.replace(/\\/g, "/");
  return /^(?:[a-z]:\/|\/\/)/i.test(slash) ? slash.toLowerCase() : slash;
}

type ReadFile = (path: string) => Promise<string>;
type FileIO = { readFile: ReadFile; writeFile(path: string, text: string): Promise<void> };

export class FileTab {
  path: string;
  state: EditorState;
  scrollTop = 0;
  conflict = false;
  saving = false;
  private baseline: string;
  private saved: Text;
  private pendingOverwrite?: string;
  private revision = 0;

  constructor(path: string, raw: string) {
    this.path = path;
    this.state = createEditorState(raw.replace(/^\uFEFF/, ""), path);
    this.saved = this.state.doc;
    this.baseline = raw;
  }

  get name() { return this.path.split(/[\\/]/).pop() || "Untitled"; }
  get dirty() { return !this.saved.eq(this.state.doc); }
  get eol() { return this.baseline.includes("\r\n") ? "\r\n" : "\n"; }

  private serialize(doc: Text) {
    const bom = this.baseline.startsWith("\uFEFF") ? "\uFEFF" : "";
    return bom + doc.sliceString(0, doc.length, this.eol);
  }

  rename(path: string) {
    this.revision++;
    this.path = path;
    this.state = this.state.update({effects: setEditorLanguage(path)}).state;
  }

  // A refresh may have started before a save, rename, or newer refresh.
  async readChanges(read: ReadFile, discard = false) {
    if (!this.path || this.saving) return;
    const id = ++this.revision;
    const doc = this.state.doc;
    const text = await read(this.path);
    if (id === this.revision) this.refresh(text, discard && doc === this.state.doc);
  }

  refresh(raw: string, discard = false) {
    if (!discard && raw === this.baseline) {
      this.conflict = false;
      return;
    }
    if (raw !== this.serialize(this.state.doc)) {
      if (this.dirty && !discard) {
        this.conflict = true;
        return;
      }
      const next = createEditorState(raw.replace(/^\uFEFF/, ""), this.path);
      const anchor = Math.min(this.state.selection.main.head, next.doc.length);
      this.state = next.update({selection: {anchor}}).state;
    }
    this.saved = this.state.doc;
    this.baseline = raw;
    this.conflict = false;
  }

  async save(path: string, io: FileIO, overwrite = false) {
    if (this.saving) return "busy";
    this.saving = true;
    this.revision++;
    const doc = this.state.doc;
    try {
      // Recheck even when no agent turn was reported. Another window can
      // write this file too. A new path was approved by the Save As dialog.
      if (this.path) {
        const disk = await io.readFile(path);
        // Confirming an overwrite applies only to the version that raised
        // the prompt. A second writer can still be busy while it is open.
        if (disk !== this.baseline && !(overwrite && disk === this.pendingOverwrite)) {
          this.pendingOverwrite = disk;
          this.conflict = true;
          return "conflict";
        }
      }
      this.pendingOverwrite = undefined;
      const raw = this.serialize(doc);
      await io.writeFile(path, raw);
      if (this.path !== path) this.rename(path);
      // Only the exact snapshot that reached disk becomes clean. The
      // editor remains usable while the filesystem request is in flight.
      this.saved = doc;
      this.baseline = raw;
      this.conflict = false;
      return "saved";
    } finally {
      this.saving = false;
    }
  }
}

export class FileTabs {
  active = new FileTab("", "");
  items = [this.active];
  private selection = 0;

  find(path: string) {
    const key = pathKey(path);
    return this.items.find(tab => pathKey(tab.path) === key);
  }

  select(tab: FileTab) {
    this.selection++;
    this.active = tab;
  }

  async open(path: string, read: ReadFile) {
    const id = ++this.selection;
    let tab = this.find(path);
    if (!tab) {
      const raw = await read(path);
      if (id !== this.selection) return null;
      tab = new FileTab(path, raw);
      this.items = this.items.filter(t => t.path || t.dirty || t.saving);
      this.items.push(tab);
    }
    this.select(tab);
    return tab;
  }

  remove(tab: FileTab) {
    const index = this.items.indexOf(tab);
    if (index < 0) return;
    this.items.splice(index, 1);
    if (!this.items.length) this.reset();
    else if (tab === this.active) this.select(this.items[Math.min(index, this.items.length - 1)]);
  }

  reset() {
    this.select(new FileTab("", ""));
    this.items = [this.active];
  }

  under(path: string) {
    const key = pathKey(path);
    return this.items.filter(tab => {
      const name = pathKey(tab.path);
      return name === key || name.startsWith(key + "/");
    });
  }

  rename(from: string, to: string) {
    for (const tab of this.under(from)) tab.rename(to + tab.path.slice(from.length));
  }
}
