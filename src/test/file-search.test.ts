import test from "node:test";
import assert from "node:assert/strict";
import { searchFiles } from "../file-search.ts";

const paths = ["main/lib.rs", "tests/main.test.rs", "src/nested/main.rs", "src/models.rs", "src/main.rs"];

test("exact names come before partial matches, with shallow copies first", () => {
  assert.deepEqual(searchFiles(paths, "  MAIN.RS "), ["src/main.rs", "src/nested/main.rs"]);
  assert.deepEqual(searchFiles(paths, "main", 2), ["src/main.rs", "src/nested/main.rs"]);
});

test("search accepts Windows separators and non-contiguous abbreviations", () => {
  assert.deepEqual(searchFiles(paths, "src\\mod"), ["src/models.rs"]);
  assert.deepEqual(searchFiles(paths, "mtst"), ["tests/main.test.rs"]);
  assert.deepEqual(searchFiles(paths, "unknown"), []);
});
