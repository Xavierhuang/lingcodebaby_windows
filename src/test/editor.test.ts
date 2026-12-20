import test from "node:test";
import assert from "node:assert/strict";
import { undoDepth } from "@codemirror/commands";
import { foldable, syntaxTree } from "@codemirror/language";
import * as editor from "../editor.ts";

test("opening a file starts a fresh undo history and editing creates the first step", () => {
  const state = editor.createEditorState("let x = 1", "app.js");
  assert.equal(undoDepth(state), 0);
  assert.equal(undoDepth(state.update({changes: {from: 0, insert: "// "}}).state), 1);
});

test("both theme changes and file type changes keep the cursor and undo stack", () => {
  const initial = editor.createEditorState("", "");
  const typed = initial.update({changes: {from: 0, insert: "fn main() {}"}, selection: {anchor: 3}}).state;
  const rust = typed.update({effects: [editor.setEditorTheme(true), editor.setEditorLanguage("src/main.rs")]}).state;
  assert.equal(rust.selection.main.head, 3);
  assert.equal(undoDepth(rust), 1);
  assert.ok(syntaxTree(rust).length && syntaxTree(rust).topNode.firstChild);
});

test("Windows paths select the right language and activate real syntax parsing", () => {
  for (const [file, name, source] of [
    ["main.RS", "Rust", "fn main() {}"], ["view.swift", "Swift", "let x = 3"],
    ["install.ps1", "PowerShell", "$name = 1"], ["main.go", "Go", "package main"],
    ["App.cs", "C#", "class App {}"], ["App.kt", "Kotlin", "val x = 2"],
    ["README.md", "Markdown", "# Project"], ["build.yaml", "YAML", "name: build"],
    ["Cargo.toml", "TOML", "[package]"], ["Makefile", "Makefile", "# target"],
    ["project.qn", "Quinny", "task build"], ["App.tsx", "TypeScript JSX", "const el = <div/>"],
  ]) {
    const path = "C:\\work\\" + file;
    assert.equal(editor.languageName(path), name);
    assert.ok(syntaxTree(editor.createEditorState(source, path)).topNode.firstChild, file);
  }
  assert.equal(editor.languageName("C:\\folder.js\\LICENSE"), "Plain Text");
});

test("nested blocks fold in TypeScript and Rust without folding the following statement", () => {
  for (const [file, header] of [["a.ts", "function f() {"], ["a.rs", "fn f() {"]]) {
    const state = editor.createEditorState(header + "\n  call();\n}\n// next", file);
    const range = foldable(state, 0, header.length);
    assert.ok(range, file);
    assert.equal(state.sliceDoc(range.from, range.to), "\n  call();\n");
  }
});
