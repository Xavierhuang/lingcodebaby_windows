// Prefer an exact filename, then contiguous filename/path matches, then
// abbreviations. The last tie-break keeps identical names stable across scans.
export function searchFiles(files: string[], query: string, limit = 50): string[] {
  const q = query.trim().replace(/\\/g, "/").toLowerCase();
  const matches: { path: string; rank: number }[] = [];
  for (const path of files) {
    const lower = path.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    let rank = 0;
    if (q && name !== q) {
      if (name.startsWith(q)) rank = 1;
      else if (name.includes(q)) rank = 2;
      else if (lower.includes(q)) rank = 3;
      else {
        // Treat explicit extensions as literal, so "main.rs" cannot match
        // a "main" folder followed by an unrelated filename ending in .rs.
        if (q.includes(".")) continue;
        let i = 0;
        for (const c of q) {
          const at = lower.indexOf(c, i);
          if (at < 0) { i = -1; break; }
          i = at + c.length;
        }
        if (i < 0) continue;
        rank = 4;
      }
    }
    matches.push({ path, rank });
  }
  return matches.sort((a, b) =>
    a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path)
  ).slice(0, limit).map(m => m.path);
}
