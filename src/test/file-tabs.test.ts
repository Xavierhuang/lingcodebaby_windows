import test from "node:test";
import assert from "node:assert/strict";
import { undoDepth } from "@codemirror/commands";
import { FileTabs, FileTab, pathKey } from "../file-tabs.ts";

function type(tab: FileTab, text: string) {
  tab.state = tab.state.update({changes: {from: 0, insert: text}, selection: {anchor: text.length}}).state;
}

test("a second spelling of a Windows file returns the edited tab, preserving cursor and undo", async () => {
  const tabs = new FileTabs();
  const first = await tabs.open("C:\\Users\\me\\a.ts", async () => "a");
  type(first!, "// ");
  const other = await tabs.open("C:/Users/me/b.ts", async () => "b");
  assert.equal(undoDepth(other!.state), 0);
  const again = await tabs.open("c:/users/me/A.ts", async () => "a");
  assert.equal(again, first);
  assert.equal(again!.state.doc.toString(), "// a");
  assert.equal(again!.state.selection.main.head, 3);
  assert.equal(undoDepth(again!.state), 1);
  assert.equal(tabs.items.length, 2);
  assert.notEqual(pathKey("/home/A"), pathKey("/home/a"));
});

test("opening a file keeps a typed untitled buffer but drops unused blank placeholders", async () => {
  const tabs = new FileTabs();
  const draft = tabs.active;
  type(draft, "draft");
  const first = await tabs.open("a", async () => "original");
  assert.deepEqual(tabs.items, [draft, first]);
  tabs.remove(first!);
  assert.equal(tabs.active, draft);
  tabs.remove(draft);
  assert.equal(tabs.active.state.doc.length, 0);
  await tabs.open("b", async () => "next");
  assert.equal(tabs.items.length, 1);
});

test("late reads cannot replace a newer choice or reopen files after changing projects", async () => {
  const tabs = new FileTabs();
  const late = tabs.open("slow", async () => "stale");
  const current = await tabs.open("fast", async () => "current");
  assert.equal(await late, null);
  assert.equal(tabs.active, current);
  const oldProject = tabs.open("late", async () => "stale");
  tabs.reset();
  assert.equal(await oldProject, null);
  assert.equal(tabs.active.path, "");
});

test("a clean tab refreshes after an agent turn but a dirty tab retains its edits", () => {
  const tab = new FileTab("a", "one");
  tab.refresh("two");
  assert.equal(tab.state.doc.toString(), "two");
  assert.equal(tab.dirty, false);
  type(tab, "+");
  tab.refresh("three");
  assert.equal(tab.state.doc.toString(), "+two");
  assert.equal(tab.conflict, true);
  tab.refresh("+two");
  assert.equal(tab.conflict, false);
  assert.equal(tab.dirty, false);
});

test("save preserves the UTF-8 BOM, CRLF and terminal newline, including edits during I/O", async () => {
  const raw = "\uFEFFfirst\r\nsecond\r\n";
  const tab = new FileTab("a", raw);
  assert.equal(tab.state.doc.toString(), "first\nsecond\n");
  type(tab, "edited\n");
  let disk = raw;
  await tab.save("a", {
    readFile: async () => disk,
    writeFile: async (_path, text) => { disk = text; type(tab, "later "); },
  });
  assert.equal(disk, "\uFEFFedited\r\nfirst\r\nsecond\r\n");
  assert.equal(tab.dirty, true);
  tab.state = tab.state.update({changes: {from: 0, to: 6}}).state;
  assert.equal(tab.dirty, false);
});

test("an external change blocks a stale save until explicitly resolved", async () => {
  const tab = new FileTab("a", "base");
  type(tab, "user ");
  let disk = "agent";
  const io = { readFile: async () => disk, writeFile: async (_path: string, text: string) => { disk = text; } };
  assert.equal(await tab.save("a", io), "conflict");
  assert.equal(disk, "agent");
  assert.equal(tab.state.doc.toString(), "user base");
  assert.equal(tab.dirty, true);
  assert.equal(await tab.save("a", io, true), "saved");
  assert.equal(disk, "user base");
  assert.equal(tab.dirty, false);
});

test("failed writes leave the buffer dirty and saveable", async () => {
  const tab = new FileTab("a", "base");
  type(tab, "user ");
  const io = {readFile: async () => "base", writeFile: async () => { throw Error("Access denied"); }};
  await assert.rejects(tab.save("a", io), /Access denied/);
  assert.equal(tab.dirty, true);
  assert.equal(await tab.save("a", {...io, writeFile: async () => {}}), "saved");
});

test("an overwrite confirmation cannot clobber another change made during the prompt", async () => {
  const tab = new FileTab("a", "base");
  type(tab, "+");
  let disk = "first edit";
  const io = {readFile: async () => disk, writeFile: async (_path: string, text: string) => { disk = text; }};
  assert.equal(await tab.save("a", io), "conflict");
  disk = "second edit";
  assert.equal(await tab.save("a", io, true), "conflict");
  assert.equal(disk, "second edit");
  assert.ok(tab.dirty);
});

test("typing during a requested reload keeps the newer edits", async () => {
  const tab = new FileTab("a", "base");
  type(tab, "+");
  const reload = tab.readChanges(async () => "other version", true);
  type(tab, "new");
  await reload;
  assert.equal(tab.state.doc.toString(), "new+base");
  assert.ok(tab.dirty && tab.conflict);
});

test("a late refresh cannot roll back an already saved buffer", async () => {
  const tab = new FileTab("a", "base");
  type(tab, "new ");
  let resolve!: (value: string) => void;
  const refresh = tab.readChanges(() => new Promise<string>(done => { resolve = done; }));
  await tab.save("a", {readFile: async () => "base", writeFile: async () => {}});
  resolve("base");
  await refresh;
  assert.equal(tab.state.doc.toString(), "new base");
  assert.equal(tab.dirty, false);
});

test("renaming a directory retains dirty documents and does not rename a sibling with the same prefix", async () => {
  const tabs = new FileTabs();
  const a = await tabs.open("C:/src/a.rs", async () => "one");
  type(a!, "+");
  const b = await tabs.open("C:/src-old/a.rs", async () => "two");
  tabs.rename("c:\\src", "C:/new");
  assert.equal(a!.path, "C:/new/a.rs");
  assert.equal(a!.dirty, true);
  assert.equal(b!.path, "C:/src-old/a.rs");
});
