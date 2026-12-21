// Keep the host list in sync with frame-src in tauri.conf.json. Validate the
// original authority before URL() can normalize aliases such as 127.1.
export function localAddress(input: string): string | null {
  const value = input.trim();
  if (/[\x00-\x1f\x7f\\]/.test(value)) return null;
  const match = /^(?:https?:\/\/)?(localhost|127\.0\.0\.1)(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(value);
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return null;
  try { return new URL(/^https?:/i.test(value) ? value : "http://" + value).href; }
  catch { return null; }
}

export function recentServers(previous: string[], input: string): string[] {
  const href = localAddress(input);
  return href ? [href, ...previous.filter(item => item !== href)].slice(0, 8) : previous;
}

export interface PreviewLink { start: number; end: number; href: string; local: boolean; }

// Only link prose and inline local addresses. Treat fenced examples as plain
// text, including while the assistant is still writing the closing fence.
export function previewLinks(text: string): PreviewLink[] {
  const links: PreviewLink[] = [];
  let fence = "";
  let offset = 0;
  for (const line of text.split("\n")) {
    const start = offset;
    offset += line.length + 1;
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    let inline = false;
    for (const match of line.matchAll(/\x60+|https?:\/\/[^\s<>"'\x60{}]+/gi)) {
      if (match[0][0] === "\x60") { inline = !inline; continue; }
      let raw = match[0].replace(/[.,;!?]+$/, "");
      // Remove excess closing punctuation around links, retaining path pairs.
      for (const [open, close] of [["(", ")"], ["[", "]"]]) {
        let extra = raw.split(close).length - raw.split(open).length;
        while (extra-- > 0 && raw.endsWith(close)) raw = raw.slice(0, -1);
      }
      const local = localAddress(raw);
      if (!local && inline) continue;
      let url: URL;
      try { url = new URL(raw); } catch { continue; }
      if (!/^https?:\/\/[^/?#@\\]+(?:[/?#]|$)/i.test(raw) || url.username || url.password) continue;
      const index = start + match.index!;
      links.push({ start: index, end: index + raw.length, href: local ?? url.href, local: !!local });
    }
  }
  return links;
}
