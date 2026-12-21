import { EditorState, Compartment, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { language as languageFacet, indentUnit, syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldKeymap, indentOnInput, StreamLanguage } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";

import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { php } from "@codemirror/lang-php";
import { rust } from "@codemirror/lang-rust";
import { markdown } from "@codemirror/lang-markdown";
import { go } from "@codemirror/legacy-modes/mode/go";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { yaml } from "@codemirror/legacy-modes/mode/yaml";
import { c, cpp, csharp, java, kotlin, objectiveC, objectiveCpp } from "@codemirror/legacy-modes/mode/clike";
import { shell } from "@codemirror/legacy-modes/mode/shell";

// Xcode-Light-like palette, matching the original SyntaxHighlighter colours.
const xcodeLight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "#aa0d91" },
  { tag: [t.typeName, t.className, t.namespace], color: "#3f6e75" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#007400" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#c41a16" },
  { tag: [t.number, t.bool, t.atom], color: "#1c00cf" },
  { tag: [t.meta, t.processingInstruction], color: "#643820" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#6c36a9" },
  { tag: [t.propertyName, t.attributeName], color: "#3f6e75" },
  { tag: [t.heading, t.strong], fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: "var(--link)", textDecoration: "underline" },
  { tag: t.tagName, color: "#aa0d91" },
]);

// Xcode-Dark counterpart. The light palette was the only one that existed, so in
// dark mode the editor drew #1c00cf navy and #007400 bottle green on a near-black
// ground — and CodeMirror, never told it was dark, kept its own light defaults
// including a BLACK caret. Same tag set, same order, dark-mode values.
const xcodeDark = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "#fc5fa3" },
  { tag: [t.typeName, t.className, t.namespace], color: "#9ef1dd" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#7f8c98" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#fc6a5d" },
  { tag: [t.number, t.bool, t.atom], color: "#d0bf69" },
  { tag: [t.meta, t.processingInstruction], color: "#fd8f3f" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#67b7a4" },
  { tag: [t.propertyName, t.attributeName], color: "#b281eb" },
  { tag: [t.heading, t.strong], fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: "var(--link)", textDecoration: "underline" },
  { tag: t.tagName, color: "#fc5fa3" },
]);

// Quinny (.qn) — a task-oriented intent language: eleven reserved words,
// indentation blocks, `#` line comments, no string literals. Port of the Mac
// app's syntax/lang_quinny.c so .qn files highlight on both platforms.
const QUINNY_KEYWORDS = new Set([
  "project", "task", "component", "goal", "input", "output",
  "constraint", "depends", "uses", "test", "success",
]);

const quinny = StreamLanguage.define<{}>({
  name: "quinny",
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") { stream.skipToEnd(); return "comment"; }
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_-]*/)) {
      return QUINNY_KEYWORDS.has(stream.current().toLowerCase()) ? "keyword" : null;
    }
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "#" } },
});

const language = new Compartment();
const appearance = new Compartment();

// Chrome the CSS can't reach: CodeMirror renders the gutters and caret itself.
// Colours come from the same custom properties as the rest of the app, so these
// follow the token blocks in styles.css instead of duplicating them. The `dark`
// flag is what switches CodeMirror's own base theme (caret, selection,
// active-line) between its &light and &dark rules.
function appearanceExtensions(dark: boolean) {
  return [
    syntaxHighlighting(dark ? xcodeDark : xcodeLight),
    EditorView.theme(
      {
        "&": { backgroundColor: "var(--bg)", color: "var(--text)" },
        ".cm-gutters": {
          backgroundColor: "var(--panel)",
          color: "var(--muted)",
          borderRight: "1px solid var(--border)",
        },
        ".cm-activeLineGutter": { backgroundColor: "var(--hover)" },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
          backgroundColor: "color-mix(in srgb, var(--primary) 25%, transparent)",
        },
        "&.cm-focused .cm-matchingBracket": {
          backgroundColor: "color-mix(in srgb, var(--primary) 20%, transparent)", outline: "1px solid var(--link)",
        },
        "&.cm-focused .cm-nonmatchingBracket": { outline: "1px solid var(--error)" },
        ".cm-foldPlaceholder": { backgroundColor: "var(--panel)", color: "var(--link)", borderColor: "var(--border)" },
      },
      { dark },
    ),
  ];
}

// Keep the status label and the parser in the same table. Reuse stream
// languages across files so each tab doesn't allocate a new set of tags.
const languages = new Map<string, { name: string; support: Extension }>();
function register(extensions: string, name: string, support: Extension) {
  for (const ext of extensions.split(" ")) languages.set(ext, { name, support });
}
register("js mjs cjs", "JavaScript", javascript());
register("jsx", "JavaScript JSX", javascript({ jsx: true }));
register("ts mts cts", "TypeScript", javascript({ typescript: true }));
register("tsx", "TypeScript JSX", javascript({ typescript: true, jsx: true }));
register("py pyw", "Python", python());
register("json", "JSON", json());
register("css", "CSS", css());
register("html htm", "HTML", html());
register("php", "PHP", php());
register("rs", "Rust", rust());
register("md markdown mdown mkd", "Markdown", markdown());
register("c h", "C", StreamLanguage.define(c));
register("cpp cc cxx hpp hxx", "C++", StreamLanguage.define(cpp));
register("m", "Objective-C", StreamLanguage.define(objectiveC));
register("mm", "Objective-C++", StreamLanguage.define(objectiveCpp));
register("cs", "C#", StreamLanguage.define(csharp));
register("java", "Java", StreamLanguage.define(java));
register("kt kts", "Kotlin", StreamLanguage.define(kotlin));
register("swift", "Swift", StreamLanguage.define(swift));
register("go", "Go", StreamLanguage.define(go));
register("ps1 psm1 psd1", "PowerShell", StreamLanguage.define(powerShell));
register("toml", "TOML", StreamLanguage.define(toml));
register("yaml yml", "YAML", StreamLanguage.define(yaml));
register("sh bash zsh", "Shell", StreamLanguage.define(shell));
register("mk", "Makefile", StreamLanguage.define(shell));
register("qn quinny", "Quinny", quinny);

function languageFor(path: string) {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const ext = name === "makefile" ? "mk" : name.includes(".") ? name.split(".").pop()! : "";
  return languages.get(ext);
}

// Reuse the editor grammars in read-only reply snippets without mounting
// an EditorView for every block in a long conversation.
export function snippetParser(info: string) {
  const aliases = new Map([["javascript", "js"], ["typescript", "ts"], ["python", "py"],
    ["rust", "rs"], ["csharp", "cs"], ["c++", "cpp"], ["shell", "sh"], ["powershell", "ps1"]]);
  const name = info.toLowerCase();
  const support = languages.get(aliases.get(name) ?? name)?.support;
  return support && EditorState.create({extensions: [support]}).facet(languageFacet)?.parser;
}

export function languageName(path: string) {
  return languageFor(path)?.name ?? "Plain Text";
}

export function setEditorLanguage(path: string) {
  return language.reconfigure(languageFor(path)?.support ?? []);
}

export function setEditorTheme(dark: boolean) {
  return appearance.reconfigure(appearanceExtensions(dark));
}

// Each document owns a state. Loading a file by replacing the previous
// document's text makes Undo restore the other file's contents.
export function createEditorState(text: string, path: string, dark = false) {
  return EditorState.create({
    doc: text,
    extensions: [
      lineNumbers(), foldGutter(), history(), drawSelection(), highlightActiveLine(),
      indentUnit.of("    "), EditorState.tabSize.of(4), indentOnInput(),
      bracketMatching(), closeBrackets(), autocompletion(),
      keymap.of([
        ...closeBracketsKeymap, indentWithTab, ...defaultKeymap,
        ...historyKeymap, ...searchKeymap, ...foldKeymap,
      ]),
      appearance.of(appearanceExtensions(dark)),
      language.of(languageFor(path)?.support ?? []),
      EditorView.lineWrapping,
    ],
  });
}
