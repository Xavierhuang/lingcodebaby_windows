export type ReplyPart =
  | { kind: "prose"; text: string }
  | { kind: "code"; language: string; text: string };

// Match backtick and tilde fences at line boundaries only. Preserve the exact
// code for Copy, including indentation and the last newline.
export function replyParts(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  const fence = /^ {0,3}(\x60{3,}|~{3,})[^\r\n]*(?:\r?\n|$)/gm;
  let cursor = 0;
  let match;
  while ((match = fence.exec(text))) {
    if (match.index > cursor) parts.push({ kind: "prose", text: text.slice(cursor, match.index) });
    const marker = match[1];
    const language = match[0].trim().slice(marker.length).trim().split(/\s/)[0].slice(0, 32);
    const end = new RegExp("^ {0,3}" + marker[0] + "{" + marker.length + ",}[ \\t]*\\r?$", "gm");
    end.lastIndex = fence.lastIndex;
    const close = end.exec(text);
    parts.push({ kind: "code", language, text: text.slice(fence.lastIndex, close?.index ?? text.length) });
    cursor = fence.lastIndex = close ? end.lastIndex : text.length;
  }
  if (cursor < text.length) parts.push({ kind: "prose", text: text.slice(cursor) });
  return parts;
}
