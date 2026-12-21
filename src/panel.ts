// The right-hand panel of the Simple workspace (SimplePanelPane.swift):
// Preview | Files | Review, collapsible to a 36px strip.
import { WebPreview } from "./web-preview";

export type TabKind = "preview" | "files" | "review";
const TABS: Array<{ kind: TabKind; title: string; icon: string }> = [
  { kind: "preview", title: "Preview", icon: "M2 4h20v16H2ZM2 9h20M6 6.5h.1M9 6.5h.1" },
  { kind: "files", title: "Files", icon: "M2 5h7l2 2h11v13H2ZM2 10h20" },
  { kind: "review", title: "Review", icon: "M4 3h16v18H4ZM8 8h8M8 15h8M12 11v8" },
];

function tabIcon(path: string) {
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + path + '"/></svg>';
}

export interface ReviewItem { file: string; diff: string; id?: string; }

export class PanelPane {
  onCollapsedChange: (collapsed: boolean) => void = () => {};
  /** The empty preview's Run app button; main.ts decides what running means. */
  onRunApp: () => void = () => {};
  onReviewFile: (path: string) => void = () => {};
  onReviewAction: (id: string, file: string, undo: boolean) => Promise<void> = async () => {};
  onQuickOpen: () => void = () => {};
  /** Hosts main.ts mounts the file tree and the editor into. */
  readonly treeHost: HTMLElement;
  readonly editorHost: HTMLElement;
  private expandButton: HTMLButtonElement;

  private root: HTMLElement;
  private strip: HTMLElement;
  private panes: Record<TabKind, HTMLElement>;
  readonly preview: WebPreview;
  private splitButton: HTMLButtonElement;
  private reviewList: HTMLElement;
  private reviewHead: HTMLElement;
  private selected: TabKind = "preview";
  private collapsed = false;
  private split = false;
  private reviewCount = document.createElement("span");

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <div class="panel-head">
        <div class="tab-strip"></div>
        <button class="btn sm split-view" title="Split editor and preview" aria-label="Split editor and preview" aria-pressed="false">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
            <rect x="2" y="3" width="16" height="14" rx="2"/><path d="M10 3v14"/>
          </svg><span>Split</span>
        </button>
        <button class="btn sm expand-editor" title="Toggle full editor (Ctrl+Shift+E)" hidden>Full editor</button>
        <button class="btn icon collapse" title="Hide panel">⟩</button>
      </div>
      <div class="panel-body">
        <div class="split-divider" role="separator" tabindex="0" aria-orientation="vertical"
          aria-label="Editor width" aria-valuemin="48" aria-valuemax="70" aria-valuenow="60"
          title="Drag to resize, double-click to reset"></div>
        <div class="tab-pane" data-tab="preview"></div>
        <div class="tab-pane" data-tab="files">
          <div class="files-split">
            <div class="files-browser">
              <button class="open-by-name" title="Quick Open (Ctrl+P)">Find a file…<kbd>Ctrl P</kbd></button>
              <div class="files-tree"></div>
            </div>
            <div class="files-editor"></div>
          </div>
        </div>
        <div class="tab-pane" data-tab="review">
          <div class="address"><span class="review-head">No changes</span></div>
          <div class="review-list"></div>
        </div>
      </div>`;
    this.strip = root.querySelector(".tab-strip") as HTMLElement;
    this.panes = {
      preview: root.querySelector('[data-tab="preview"]') as HTMLElement,
      files: root.querySelector('[data-tab="files"]') as HTMLElement,
      review: root.querySelector('[data-tab="review"]') as HTMLElement,
    };
    this.setupDivider(root.querySelector<HTMLElement>(".split-divider")!);
    this.preview = new WebPreview(this.panes.preview, () => this.onRunApp());
    this.splitButton = root.querySelector(".split-view")!;
    this.splitButton.onclick = () => {
      this.split = !this.split;
      this.expand(true);
      this.renderStrip();
    };
    this.reviewList = root.querySelector(".review-list") as HTMLElement;
    this.reviewHead = root.querySelector(".review-head") as HTMLElement;
    this.treeHost = root.querySelector(".files-tree") as HTMLElement;
    this.editorHost = root.querySelector(".files-editor") as HTMLElement;
    this.expandButton = root.querySelector(".expand-editor") as HTMLButtonElement;
    this.expandButton.onclick = () => {
      this.expand(!this.expanded);
      this.renderStrip();
    };
    root.querySelector<HTMLButtonElement>(".open-by-name")!.onclick = () => this.onQuickOpen();
    (root.querySelector(".btn.collapse") as HTMLButtonElement).onclick = () => this.setCollapsed(true);
    this.select(this.selected);
    this.setReview([]);
  }

  private setupDivider(divider: HTMLElement) {
    const body = divider.parentElement!;
    let percent = 60;
    const resize = (value: number) => {
      percent = Math.round(Math.max(48, Math.min(70, value)));
      body.style.setProperty("--editor-width", percent + "%");
      divider.setAttribute("aria-valuenow", String(percent));
    };
    divider.onpointerdown = e => {
      if (e.button === 0) divider.setPointerCapture(e.pointerId);
    };
    divider.onpointermove = e => {
      if (!divider.hasPointerCapture(e.pointerId)) return;
      const rect = body.getBoundingClientRect();
      resize(100 * (e.clientX - rect.left) / rect.width);
    };
    divider.ondblclick = () => resize(60);
    divider.onkeydown = e => {
      if (e.key === "ArrowLeft") resize(percent - 2);
      else if (e.key === "ArrowRight") resize(percent + 2);
      else if (e.key === "Home") resize(48);
      else if (e.key === "End") resize(70);
      else if (e.key === "Enter") resize(60);
      else return;
      e.preventDefault();
    };
  }

  private select(tab: TabKind) {
    this.split = false;
    if (tab === "review") this.expand(false);
    this.selected = tab;
    for (const k of Object.keys(this.panes) as TabKind[]) this.panes[k].classList.toggle("active", k === tab);
    this.renderStrip();
  }

  setCollapsed(collapsed: boolean) {
    if (this.collapsed === collapsed) return;
    this.collapsed = collapsed;
    this.root.classList.toggle("collapsed", collapsed);
    this.renderStrip();
    this.onCollapsedChange(collapsed);
  }
  isCollapsed() { return this.collapsed; }
  get showingFiles() { return !this.collapsed && (this.split || this.selected === "files"); }
  private get expanded() { return this.root.classList.contains("expanded"); }

  showFiles() {
    this.setCollapsed(false);
    if (!this.split) this.select("files");
  }

  showPreview() {
    this.setCollapsed(false);
    if (!this.split) this.select("preview");
  }

  toggleEditor() {
    const close = this.expanded && this.showingFiles;
    this.showFiles();
    this.expand(!close);
    this.renderStrip();
  }

  private expand(on: boolean) {
    if (!on) this.split = false;
    this.root.classList.toggle("expanded", on);
  }

  setReview(items: ReviewItem[]) {
    const pending = items.filter(item => item.id).length;
    const history = items.length - pending;
    this.reviewHead.textContent = [
      pending ? pending + " to review" : "",
      history ? history + " in history" : "",
    ].filter(Boolean).join(" · ") || "No changes";
    const badge = this.reviewCount;
    badge.className = "review-count";
    badge.textContent = String(pending);
    badge.hidden = !pending;
    this.root.querySelector('.tab[aria-label="Review"]')?.append(badge);
    this.reviewList.innerHTML = "";
    if (!items.length) {
      const e = document.createElement("div");
      e.className = "panel-empty";
      e.innerHTML = "<b>No changes</b><span>Edits the agent makes show up here.</span>";
      this.reviewList.appendChild(e);
      return;
    }
    if (pending) {
      const hint = document.createElement("p");
      hint.className = "review-hint";
      hint.textContent = "Changes are on disk. Review them before the next prompt or switching chats.";
      this.reviewList.append(hint);
    }
    for (const it of items) {
      const box = document.createElement("div");
      box.className = "review-file";
      const name = document.createElement("button");
      name.className = "name";
      name.textContent = it.file.split(/[\\/]/).slice(-2).join("/");
      name.title = "Open " + it.file;
      name.onclick = () => this.onReviewFile(it.file);
      const pre = document.createElement("pre");
      for (const line of it.diff.split("\n")) {
        const span = document.createElement("span");
        span.className = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
        span.textContent = line + "\n";
        pre.appendChild(span);
      }
      const row = document.createElement("div");
      row.className = "review-row";
      row.append(name);
      const id = it.id;
      if (id) {
        for (const undo of [true, false]) {
          const action = document.createElement("button");
          action.className = "btn sm" + (undo ? " undo-review" : " primary keep-review");
          action.textContent = undo ? "Undo" : "Keep";
          action.onclick = async () => {
            const buttons = row.querySelectorAll("button");
            buttons.forEach(b => b.disabled = true);
            try { await this.onReviewAction(id, it.file, undo); }
            finally { buttons.forEach(b => b.disabled = false); }
          };
          row.append(action);
        }
      } else {
        const label = document.createElement("span");
        label.textContent = "History";
        label.className = "faint";
        row.append(label);
      }
      box.append(row, pre);
      this.reviewList.appendChild(box);
    }
  }

  private renderStrip() {
    this.strip.innerHTML = "";
    const head = this.root.querySelector(".panel-head") as HTMLElement;
    const collapseBtn = head.querySelector(".btn.collapse") as HTMLButtonElement;
    this.root.classList.toggle("split", this.split);
    this.splitButton.hidden = this.expandButton.hidden = this.collapsed || this.selected === "review";
    this.splitButton.setAttribute("aria-pressed", String(this.split));
    this.expandButton.textContent = this.expanded ? "Back to chat" : this.selected === "files" ? "Full editor" : "Expand";
    this.expandButton.title = this.expanded ? "Back to chat" : this.selected === "files" ? "Full editor (Ctrl+Shift+E)" : "Expand preview";
    this.expandButton.setAttribute("aria-pressed", String(this.expanded));
    if (this.collapsed) {
      const cur = TABS.find((t) => t.kind === this.selected)!;
      const show = document.createElement("button");
      show.className = "btn icon";
      show.title = "Show panel";
      show.innerHTML = tabIcon(cur.icon);
      show.onclick = () => this.setCollapsed(false);
      this.strip.appendChild(show);
      collapseBtn.hidden = true;
      return;
    }
    collapseBtn.hidden = false;
    for (const t of TABS) {
      const b = document.createElement("button");
      b.className = "tab" + (!this.split && t.kind === this.selected ? " selected" : "");
      b.title = t.kind === "preview" ? "Show Web Preview (Ctrl+Shift+P)" : t.title;
      b.setAttribute("aria-label", t.title);
      b.setAttribute("aria-pressed", String(!this.split && t.kind === this.selected));
      b.innerHTML = `${tabIcon(t.icon)}<span class="tab-title">${t.title}</span>`;
      b.onclick = () => this.select(t.kind);
      if (t.kind === "review" && this.reviewCount.textContent) b.append(this.reviewCount);
      this.strip.appendChild(b);
    }
  }
}
