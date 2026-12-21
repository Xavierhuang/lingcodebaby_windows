import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { localAddress, recentServers } from "./preview-links";
import { alertDialog } from "./ui";

type NativeStatus = { title: string; sub: string; button: string };
type Project = { index: string | null } | { status: NativeStatus; error?: string };

function icon(path: string) {
  return `<svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

// The frame stays mounted when switching tabs or splitting the workspace.
// Server suggestions never contact a host until the user opens an address.
export class WebPreview {
  private frame: HTMLIFrameElement;
  private input: HTMLInputElement;
  private empty: HTMLElement;
  private projectButton: HTMLButtonElement;
  private reloadButton: HTMLButtonElement;
  private external: HTMLButtonElement;
  private recent: HTMLSelectElement;
  private feedback: HTMLElement;
  private project: Project = { index: null };
  private hasFolder = false;
  private servers: string[] = [];
  private local: string | null = null;

  constructor(host: HTMLElement, run: () => void) {
    host.innerHTML = `
      <div class="browser-frame">
        <form class="address preview-address">
          <button type="button" class="project-home" title="Back to project" aria-label="Back to project" hidden>
            ${icon("M3 10 12 3l9 7v10H3ZM9 20v-7h6v7")}</button>
          <button type="button" class="reload" title="Reload preview" aria-label="Reload preview">
            ${icon("M20 5v6h-6M20 11a8 8 0 1 0-1 6")}</button>
          <div class="preview-location">
            <input class="url" aria-label="Local preview address" placeholder="localhost:5173" autocomplete="off" autocapitalize="none" spellcheck="false">
            <button class="preview-go" title="Open local address" aria-label="Open local address">
              ${icon("M4 12h16m-7-7 7 7-7 7")}</button>
            <label class="preview-recent" title="Local servers in this project" hidden>
              ${icon("m6 9 6 6 6-6")}
              <select aria-label="Local servers in this project"></select>
            </label>
          </div>
          <button type="button" class="external" title="Open address in browser" aria-label="Open address in browser" hidden>
            ${icon("M14 4h6v6m0-6L10 14m0-9H4v15h15v-6")}</button>
        </form>
        <div role="alert" class="preview-error" hidden></div>
        <iframe class="preview-frame" title="Preview" sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer" hidden></iframe>
        <div class="panel-empty preview-empty">
          <b></b><span class="sub"></span><button class="btn primary run-preview"></button>
        </div>
      </div>`;
    this.frame = host.querySelector("iframe")!;
    this.input = host.querySelector(".url")!;
    this.empty = host.querySelector(".preview-empty")!;
    this.feedback = host.querySelector(".preview-error")!;
    this.projectButton = host.querySelector(".project-home")!;
    this.reloadButton = host.querySelector(".reload")!;
    this.external = host.querySelector(".external")!;
    this.recent = host.querySelector("select")!;
    this.empty.querySelector<HTMLButtonElement>(".run-preview")!.onclick = run;
    this.projectButton.onclick = () => { this.local = null; this.render(); };
    this.reloadButton.onclick = () => this.reload();
    this.external.onclick = async () => {
      if (!this.local) return;
      try { await openUrl(this.local); }
      catch (e) { await alertDialog("Couldn't open the browser. " + String(e)); }
    };
    this.recent.onchange = () => {
      if (this.recent.value) this.open(this.recent.value);
      this.recent.selectedIndex = 0;
    };
    this.input.onfocus = () => this.input.select();
    this.input.oninput = () => { this.feedback.hidden = true; };
    this.input.onkeydown = e => {
      if (e.key !== "Escape") return;
      this.input.value = this.local ?? "";
      this.feedback.hidden = true;
      this.input.blur();
    };
    host.querySelector("form")!.onsubmit = e => {
      e.preventDefault();
      this.open(this.input.value);
    };
    this.render();
  }

  get isLocal() { return this.local !== null; }

  reset() {
    this.hasFolder = true;
    this.servers = [];
    this.recent.replaceChildren();
    this.recent.parentElement!.hidden = true;
    this.local = null;
    this.setPreview(null);
  }

  suggest(url: string) {
    if (this.servers[0] === url) return;
    this.servers = recentServers(this.servers, url);
    this.recent.replaceChildren(new Option("Local servers", ""),
      ...this.servers.map(href => new Option(href, href)));
    this.recent.parentElement!.hidden = !this.servers.length;
  }

  open(input: string) {
    const href = localAddress(input);
    // Never frame the desktop UI itself when running the Vite development build.
    if (!href || new URL(href).origin === location.origin) {
      this.feedback.textContent = "Enter a local server address such as http://localhost:5173.";
      this.feedback.hidden = false;
      this.input.focus();
      return;
    }
    this.suggest(href);
    this.local = href;
    this.render();
    this.input.blur();
  }

  setPreview(index: string | null) {
    this.project = { index };
    if (!this.local) this.render();
  }

  setNativeRun(status: NativeStatus, error?: string) {
    this.project = { status, error };
    if (!this.local) this.render();
  }

  // A dev server handles hot reload itself. Do not reset its route or form
  // state every time the agent finishes a turn or the user saves a file.
  projectEdited() { if (!this.local) this.reload(); }

  private navigate(url: string | null) {
    const previous = this.frame.getAttribute("src");
    if (url && this.local) {
      // Assigning the same fragment URL only scrolls in Chromium. A fresh
      // browsing context performs a real reload without changing the URL.
      const frame = this.frame.cloneNode(false) as HTMLIFrameElement;
      frame.src = url;
      this.frame.replaceWith(frame);
      this.frame = frame;
    } else if (url) this.frame.src = url;
    else this.frame.removeAttribute("src");
    if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
  }

  reload() {
    if (this.local) this.navigate(this.local);
    else if ("index" in this.project && this.project.index) {
      const url = convertFileSrc(this.project.index);
      this.navigate(url.startsWith("blob:") ? url : url + (url.includes("?") ? "&" : "?") + "t=" + Date.now());
    }
  }

  private render() {
    const path = "index" in this.project ? this.project.index : null;
    const native = "status" in this.project ? this.project : null;
    const visible = !!(path || this.local);
    this.projectButton.hidden = this.external.hidden = !this.local;
    this.reloadButton.disabled = !visible;
    // A native app's status is polled. Do not replace a half-typed address.
    if (!native || this.local || document.activeElement !== this.input) {
      this.feedback.hidden = true;
      this.input.value = this.local ?? "";
    }
    this.input.placeholder = path ? path.split(/[\\/]/).slice(-2).join("/") : "localhost:5173";
    this.input.title = this.local || path || "Enter a local server address";
    this.frame.hidden = !visible;
    this.empty.hidden = visible;
    if (visible) { this.reload(); return; }
    this.navigate(null);
    this.empty.querySelector("b")!.textContent = native?.status.title ?? "Preview your app";
    this.empty.querySelector(".sub")!.textContent = native?.error || native?.status.sub ||
      (this.hasFolder ? "Run your project or enter a local server address above." : "Open a project or enter a local server address above.");
    const run = this.empty.querySelector<HTMLButtonElement>(".run-preview")!;
    run.hidden = !this.hasFolder;
    run.textContent = native?.status.button ?? "Run app";
  }
}
