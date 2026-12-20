import { api } from "./api";
import { searchFiles } from "./file-search";

export async function quickOpen(folder: string, open: (path: string) => void) {
  if (document.querySelector(".quick-open")) return;
  const dialog = document.createElement("dialog");
  dialog.className = "quick-open";
  dialog.setAttribute("aria-label", "Quick Open");
  dialog.innerHTML = `
    <input autofocus role="combobox" aria-label="Find a file" aria-controls="file-results"
      aria-expanded="true" autocomplete="off" placeholder="Find a file by name or path…">
    <div id="file-results" role="listbox" aria-label="Matching files"></div>
    <div class="file-search-note" role="status">Looking for files…</div>`;
  const input = dialog.querySelector("input")!;
  const list = dialog.querySelector<HTMLElement>("#file-results")!;
  const note = dialog.querySelector<HTMLElement>(".file-search-note")!;
  dialog.onclose = () => dialog.remove();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  document.body.append(dialog);
  dialog.showModal();
  let index: Awaited<ReturnType<typeof api.projectFiles>>;
  try {
    index = await api.projectFiles(folder);
  } catch (e) {
    note.textContent = "Couldn't list files. " + String(e);
    return;
  }
  if (!dialog.open) return;
  let selected = 0;
  let paths: string[] = [];
  function choose(i: number) {
    if (!paths[i]) return;
    dialog.close();
    open(paths[i]);
  }
  function highlight(i: number) {
    if (!paths.length) return;
    list.children[selected]?.setAttribute("aria-selected", "false");
    selected = (i + paths.length) % paths.length;
    const row = list.children[selected];
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }
  function render() {
    paths = searchFiles(index.files, input.value);
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren();
    paths.forEach((path, i) => {
      const row = document.createElement("div");
      row.id = "file-option-" + i;
      row.setAttribute("role", "option");
      const name = document.createElement("strong");
      name.textContent = path.slice(path.lastIndexOf("/") + 1);
      const dir = document.createElement("span");
      dir.textContent = path.slice(0, path.lastIndexOf("/") + 1);
      row.title = path;
      row.append(name, dir);
      row.onclick = () => choose(i);
      list.append(row);
    });
    highlight(0);
    note.textContent = (paths.length ? "↑ ↓  Select     Enter  Open     Esc  Close" : "No matching files") +
      (index.truncated ? "   ·   Showing part of this large project" : "");
  }
  input.oninput = render;
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter") choose(selected);
    else if (event.key === "ArrowDown") highlight(selected + 1);
    else if (event.key === "ArrowUp") highlight(selected - 1);
    else return;
    event.preventDefault();
  };
  render();
}
