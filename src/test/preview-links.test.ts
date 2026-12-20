import { test } from "node:test";
import assert from "node:assert/strict";
import { localAddress, previewLinks, recentServers } from "../preview-links.ts";

test("manual addresses accept an optional scheme and preserve routes, queries and fragments", () => {
  assert.equal(localAddress(" localhost:5173/one/../demo?x=2#card "), "http://localhost:5173/demo?x=2#card");
  assert.equal(localAddress("HTTPS://127.0.0.1:8443/hello world"), "https://127.0.0.1:8443/hello%20world");
  assert.equal(localAddress("http://LOCALHOST:80"), "http://localhost/");
  assert.equal(localAddress("127.0.0.1:65535"), "http://127.0.0.1:65535/");
});

test("only literal loopback hosts with valid ports may load in the preview", () => {
  for (const address of [
    "", "https://example.org", "http://localhost.example", "http://example.org/localhost",
    "http://127.0.0.1@other.org", "http://user@localhost:5173", "http://@localhost",
    "http://localhost:", "localhost:000000", "localhost:0", "http://localhost:65536",
    "localhost:1e3", "http://127.1", "http://2130706433", "http://%6cocalhost",
    "file:///C:/data", "javascript:alert(1)", "//localhost:3000", "http://localhost\\@bad",
    "https://local\nhost:3000", "http://tauri.localhost", "http://asset.localhost",
  ]) assert.equal(localAddress(address), null, address);
});

test("chat links respect Markdown, keep balanced paths and preserve offsets", () => {
  const text = "See [preview](http://localhost:5173/hello(a)?x=1#top). And https://example.org/docs! " +
    "Try " + "\x60http://127.0.0.1:8000\x60 or \x60https://example.org/sample\x60.\n" +
    "~~~sh\ncurl http://localhost:9000\n~~~\n" +
    "Then HTTP://LOCALHOST:8080/foo, http://user@localhost:80 and http://localhost:99999";
  const links = previewLinks(text);
  assert.deepEqual(links.map(l => text.slice(l.start, l.end)), [
    "http://localhost:5173/hello(a)?x=1#top", "https://example.org/docs",
    "http://127.0.0.1:8000", "HTTP://LOCALHOST:8080/foo",
  ]);
  assert.deepEqual(links.map(l => l.local), [true, false, true, true]);
  assert.equal(links[0].href, "http://localhost:5173/hello(a)?x=1#top");
  assert.equal(links[3].href, "http://localhost:8080/foo");
  assert.equal(previewLinks("just text\n\x60\x60\x60\nhttp://localhost:7777").length, 0);
});

test("lookalike domains are never routed to the preview", () => {
  const links = previewLinks("https://localhost.evil.com/a http://localhost:12@evil.com http://remote.test/?next=http://localhost:123");
  assert.equal(links.length, 2);
  assert.ok(links.every(link => !link.local));
});

test("local suggestions stay unique, newest first and bounded, with no remote addresses", () => {
  let items: string[] = [];
  for (let port = 3000; port < 3015; port++) items = recentServers(items, "localhost:" + port);
  items = recentServers(items, "http://LOCALHOST:3012/");
  assert.equal(items[0], "http://localhost:3012/");
  assert.equal(new Set(items).size, 8);
  assert.equal(items.length, 8);
  assert.deepEqual(recentServers(items, "https://example.org"), items);
});
