import { test } from "node:test";
import assert from "node:assert/strict";
import { replyParts } from "../reply-parts.ts";

test("code keeps indentation, Windows line endings and literal markup", () => {
  const text = "Intro\r\n~~~html sample\r\n  <b>hello</b>\r\n~~~\r\nAfter";
  assert.deepEqual(replyParts(text), [
    { kind: "prose", text: "Intro\r\n" },
    { kind: "code", language: "html", text: "  <b>hello</b>\r\n" },
    { kind: "prose", text: "\nAfter" },
  ]);
});
test("unclosed fences, inline snippets and nested shorter fences", () => {
  const ticks = "```";
  const text = "Use `code`\n" + ticks + "`ts\n" + ticks + "\n" + ticks + "`\n~~~\nfinal";
  assert.deepEqual(replyParts(text), [
    { kind: "prose", text: "Use `code`\n" },
    { kind: "code", language: "ts", text: ticks + "\n" },
    { kind: "prose", text: "\n" },
    { kind: "code", language: "", text: "final" },
  ]);
});
