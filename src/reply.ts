import { classHighlighter, highlightCode } from "@lezer/highlight";
import { openUrl } from "@tauri-apps/plugin-opener";
import { snippetParser } from "./editor";
import { previewLinks } from "./preview-links";
import { replyParts } from "./reply-parts";
import { alertDialog } from "./ui";

function codeCard(text: string, language: string) {
  const card = document.createElement("section");
  card.className = "code-card";
  const head = document.createElement("header");
  const label = document.createElement("span");
  label.textContent = language || "Code";
  const copy = document.createElement("button");
  copy.className = "copy-code";
  copy.textContent = "Copy code";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
      window.setTimeout(() => { copy.textContent = "Copy code"; }, 1600);
    } catch { await alertDialog("Couldn't access the clipboard. Select the code and press Ctrl+C."); }
  };
  head.append(label, copy);
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  const parser = text.length <= 32_768 && snippetParser(language);
  if (parser) {
    highlightCode(text, parser.parse(text), classHighlighter, (value, classes) => {
      if (!classes) { code.append(value); return; }
      const token = document.createElement("span");
      token.className = classes;
      token.textContent = value;
      code.append(token);
    }, () => code.append("\n"));
  } else code.textContent = text;
  pre.append(code);
  card.append(head, pre);
  return card;
}

function appendInline(parent: DocumentFragment, text: string) {
  // Never turn assistant HTML into executable markup.
  let start = 0;
  for (const m of text.matchAll(/\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*/g)) {
    parent.append(text.slice(start, m.index));
    const span = document.createElement(m[1] ? "code" : "strong");
    span.textContent = m[1] ?? m[2];
    parent.append(span);
    start = m.index! + m[0].length;
  }
  parent.append(text.slice(start));
}

export function renderReply(text: string, openLocal: (url: string) => void, suggest: (url: string) => void) {
  const frag = document.createDocumentFragment();
  for (const part of replyParts(text)) {
    if (part.kind === "code") {
      frag.append(codeCard(part.text, part.language));
      continue;
    }
    // Block margins already separate code cards from the surrounding prose.
    const prose = part.text.replace(/^[\r\n]+|[\r\n]+$/g, "");
    let last = 0;
    for (const { start, end, href, local } of previewLinks(prose)) {
      const quoted = prose[start - 1] === "`" && prose[end] === "`";
      appendInline(frag, prose.slice(last, quoted ? start - 1 : start));
      const a = document.createElement("a");
      a.className = "chat-link";
      a.textContent = prose.slice(start, end);
      a.href = "#";
      if (local) {
        suggest(href);
        a.title = "Open in Preview";
      }
      a.onclick = async ev => {
        ev.preventDefault();
        if (local) { openLocal(href); return; }
        try { await openUrl(href); }
        catch (e) { await alertDialog("Couldn't open the link. " + String(e)); }
      };
      frag.append(a);
      last = quoted ? end + 1 : end;
    }
    appendInline(frag, prose.slice(last));
  }
  return frag;
}
