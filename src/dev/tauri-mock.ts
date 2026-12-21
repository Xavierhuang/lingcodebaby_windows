// Dev-only stand-in for the Tauri bridge so the front end can be opened in a
// plain browser (VITE_MOCK_TAURI=1 npm run dev) and screenshotted. An
// in-memory folder with an index.html, canned prefs and a scripted chat turn.
// Never bundled: vite.config.ts only aliases the Tauri packages here in dev.

const FOLDER = "C:/Users/dev/Projects/lingcut";
const files = new Map<string, string>([
  [`${FOLDER}/index.html`, "<!doctype html><html><body style='font-family:system-ui;padding:24px'><h1>lingcut</h1><p>Hello from the preview.</p></body></html>"],
  [`${FOLDER}/style.css`, "body { color: #333; }"],
  [`${FOLDER}/app.js`, "console.log('hi');"],
]);
let baseline = new Map<string, string>();
const pending = new Map<string, { before: string; after: string }>();
let attachmentNumber = 0;
const dirs = new Set<string>([FOLDER, `${FOLDER}/assets`]);
let prefs = { model: "lingmodel", play_sounds: true, use_custom_endpoint: false, custom_endpoint_url: "", onboarding_complete: true, appearance: "system" };

function listDir(path: string) {
  const out: Array<{ name: string; path: string; is_dir: boolean }> = [];
  for (const d of dirs) if (d !== path && d.startsWith(path + "/") && !d.slice(path.length + 1).includes("/")) out.push({ name: d.split("/").pop()!, path: d, is_dir: true });
  for (const f of files.keys()) if (f.startsWith(path + "/") && !f.slice(path.length + 1).includes("/")) out.push({ name: f.split("/").pop()!, path: f, is_dir: false });
  return out.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
}

const remotePort = () => new URLSearchParams(location.search).get("mockremote");

export class Channel<T> { onmessage: (m: T) => void = () => {}; }

export async function invoke<T>(cmd: string, args: any = {}): Promise<T> {
  await new Promise((r) => setTimeout(r, 15));
  const a = args as any;
  switch (cmd) {
    // ?mockremote=<port>: remote access on, talking to a test relay on localhost.
    case "get_prefs": return (remotePort() ? { ...prefs, remote_access: true } : prefs) as T;
    case "remote_register": return ({ hostId: "mock-host", name: "mock-pc", wsUrl: `ws://127.0.0.1:${remotePort()}` }) as T;
    case "set_prefs": prefs = a.prefs; return undefined as T;
    case "list_dir": if (!dirs.has(a.path)) throw new Error("no such dir"); return listDir(a.path) as T;
    case "project_files": return {
      files: [...files.keys()].filter(f => f.startsWith(a.folder + "/")).map(f => f.slice(a.folder.length + 1))
        .filter(f => !f.split("/").some(part => part.startsWith("."))),
      truncated: false,
    } as T;
    case "rename_path": {
      const path = a.from.slice(0, a.from.lastIndexOf("/") + 1) + a.toName;
      const text = files.get(a.from);
      if (text === undefined || files.has(path)) throw new Error("Could not rename");
      files.delete(a.from);
      files.set(path, text);
      return path as T;
    }
    case "read_text_file": { const v = files.get(a.path); if (v === undefined) throw new Error("no such file"); return v as T; }
    case "write_text_file": files.set(a.path, a.contents); { const d = a.path.slice(0, a.path.lastIndexOf("/")); dirs.add(d); } return undefined as T;
    case "create_dir": { const p = `${a.parent}/${a.name}`; if (dirs.has(p)) throw new Error("exists"); dirs.add(p); return p as T; }
    case "create_file": { const p = `${a.parent}/${a.name}`; files.set(p, ""); return p as T; }
    case "trash_path": files.delete(a.path); dirs.delete(a.path); return undefined as T;
    case "run_target": return (files.has(a.folder + "/index.html")
      ? { kind: "web", label: "index.html", badge: "Web app", path: a.folder + "/index.html", command: null }
      : null) as T;
    case "deploy_has_index": return files.has(`${a.folder}/index.html`) as T;
    case "history_load": return ({ session: "legacy-sess", model: "lingmodel", messages: [
      { kind: "user", text: "Make the hero say hello", clean: true },
      { kind: "tool", text: "🔧 Read index.html", clean: false },
      { kind: "edit", text: "✏️ Edit index.html\n- <h1>lingcut</h1>\n+ <h1>Hello</h1>", clean: true },
      { kind: "assistant", text: "Done — the hero now says Hello.", clean: true },
    ] }) as T;
    case "cloud_autoconnect_backend": return false as T;
    case "scaffold_agent_files": return null as T;
    case "anthropic_key_present": case "deepseek_key_present": return false as T;
    case "endpoint_get_config": return ({ enabled: false, url: "", key_present: false, model: "", label: "Custom · endpoint" }) as T;
    case "review_begin":
      baseline = new Map(files);
      pending.clear();
      return "turn" as T;
    case "review_finish": {
      const changes = [];
      for (const path of a.files) {
        const before = baseline.get(path), after = files.get(path);
        if (before === undefined || after === undefined || before === after) continue;
        pending.set(path, { before, after });
        changes.push({ file: path.slice(FOLDER.length + 1), id: path, diff: "- " + before + "\n+ " + after });
      }
      return changes as T;
    }
    case "review_resolve": {
      const change = pending.get(a.id);
      if (!change || (a.undo && files.get(a.id) !== change.after)) throw new Error("The file changed after this edit.");
      if (a.undo) files.set(a.id, change.before);
      pending.delete(a.id);
      return undefined as T;
    }
    case "voice_input":
      await new Promise(resolve => setTimeout(resolve, 550));
      return "Show me the changes" as T;
    case "voice_cancel": return undefined as T;
    case "attach_save": {
      const path = FOLDER + "/.lingcode/attachments/queued-" + (++attachmentNumber) + "." + a.ext;
      files.set(path, atob(a.dataBase64));
      return path as T;
    }
    case "attach_remove": files.delete(a.path); return undefined as T;
    case "claude_abort": return undefined as T;
    case "codex_models": return ([
      { slug: "gpt-6-astra", name: "GPT-6-Astra", description: "Frontier intelligence for the most demanding work.", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], default_effort: "low" },
      { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", description: "Fast and capable for everyday coding.", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], default_effort: "low" },
    ]) as T;
    case "claude_send": {
      const ch = a.onEvent as Channel<any>;
      const say = (m: any, ms: number) => setTimeout(() => ch.onmessage(m), ms);
      // ?mockfail=nosession: a resumed turn dies the way the CLI does when its
      // saved session is gone. ?mockfail=silent: it dies printing nothing.
      const fail = new URLSearchParams(location.search).get("mockfail");
      if (fail && a.resume && sendCount++ < 2) {
        const stderr = fail === "nosession" ? `No conversation found with session ID: ${a.resume}` : "";
        say({ kind: "done", stderr, code: 1 }, 300);
        await new Promise((r) => setTimeout(r, 350));
        return undefined as T;
      }
      say({ kind: "session", id: "mock-sess" }, 50);
      // ?mockdrop=N: the first N turns die with ECONNRESET after a couple of
      // steps, to exercise the automatic resume.
      if (sendCount++ < Number(new URLSearchParams(location.search).get("mockdrop") || 0)) {
        say({ kind: "text", text: "I'll look at the page first, then change the greeting." }, 200);
        say({ kind: "tool", name: "Read", detail: "index.html" }, 400);
        say({ kind: "tool", name: "Bash", detail: "npm run build" }, 700);
        say({ kind: "result", text: "API Error: Connection stopped (ECONNRESET)", is_error: true }, 1000);
        say({ kind: "done", stderr: "" }, 1050);
        await new Promise((r) => setTimeout(r, 1100));
        return undefined as T;
      }
      say({ kind: "text", text: "Picking up where I left off: editing the paragraph." }, 200);
      say({ kind: "tool", name: "Read", detail: "index.html" }, 300);
      say({ kind: "edit", name: "Edit", input: { file_path: `${FOLDER}/index.html`, old_string: "<p>Hello from the preview.</p>", new_string: "<p>Hello, world.</p>" } }, 700);
      // ?mocklong=N: an N-paragraph reply, long enough to scroll while it streams.
      const longN = Number(new URLSearchParams(location.search).get("mocklong") || 0);
      const preview = new URLSearchParams(location.search).get("mockpreview");
      const sample = new URLSearchParams(location.search).has("mockcode");
      const answer = sample ? "I updated the **greeting** in `index.html`. The preview now shows the new text.\n\n```javascript\nconst message = \"Hello, world.\";\ndocument.querySelector(\"p\").textContent = message;\n```\n\nOpen Review to compare the two versions." : preview ? "Your app is running at " + preview + "." : Array.from({ length: Math.max(1, longN) }, (_, i) =>
        (longN ? `Paragraph ${i + 1}. ` : "") + "I changed the paragraph to say Hello, world. The preview reloads on its own, so you should see it right away.").join("\n\n");
      const words = answer.split(/(?<= )/);
      words.forEach((w, i) => say({ kind: "delta", text: w }, 900 + i * 60));
      const end = 900 + words.length * 60;
      say({ kind: "text", text: answer }, end + 50);
      say({ kind: "result", text: answer, is_error: false }, end + 150);
      say({ kind: "done", stderr: "" }, end + 250);
      await new Promise((r) => setTimeout(r, end + 350));
      files.set(`${FOLDER}/index.html`, files.get(`${FOLDER}/index.html`)!.replace("Hello from the preview.", "Hello, world."));
      return undefined as T;
    }
    default: throw new Error(`mock: unhandled command ${cmd}`);
  }
}

let sendCount = 0;

export function convertFileSrc(path: string): string {
  // Serve the in-memory index.html as a blob so the iframe has something to show.
  const html = files.get(path) || "<p>missing</p>";
  return URL.createObjectURL(new Blob([html], { type: "text/html" }));
}

export async function listen<T>(_name: string, _cb: (ev: { payload: T }) => void): Promise<() => void> { return () => {}; }
export const UserAttentionType = { Informational: 2 } as const;
export function getCurrentWindow() {
  return { setTitle: async (_t: string) => {}, isFocused: async () => true, requestUserAttention: async (_k: number) => {},
    onCloseRequested: async () => () => {} };
}
export async function save() { return `${FOLDER}/untitled.txt`; }
export async function open(opts: any): Promise<string | null> {
  return opts && opts.directory ? FOLDER : `${FOLDER}/index.html`;
}
export async function openUrl(url: string) { window.open(url, "_blank"); }
export async function check() { return null; }
export async function relaunch() {}
