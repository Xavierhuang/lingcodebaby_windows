// A real cross-origin loopback page exercises the iframe and its CSP. Only
// the Tauri bridge is mocked, so no workspace or user account is needed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { createServer as createViteServer } from "vite";

test("preview from a chat link, edit in split view and return to the project", async t => {
  const requests = [];
  const project = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end('<input placeholder="Editing note">');
  });
  project.listen(0, "127.0.0.1");
  await once(project, "listening");
  t.after(() => project.close());
  const address = "http://127.0.0.1:" + project.address().port + "/demo?item=1#card";

  process.env.VITE_MOCK_TAURI = "1";
  const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  const policy = conf.app.security.csp.split(";").find(rule => rule.trim().startsWith("frame-src "));
  assert.ok(policy);
  const vite = await createViteServer({
    logLevel: "error",
    // The in-memory file mock uses a blob URL in place of Tauri's asset protocol.
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, headers: { "Content-Security-Policy": policy + " blob:" } },
  });
  await vite.listen();
  t.after(() => vite.close());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", err => { console.error(err); errors.push(err.message); });
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text() + " " + msg.location().url); });
  const params = new URLSearchParams({ folder: "C:/Users/dev/Projects/lingcut", mockpreview: address });
  await page.goto(vite.resolvedUrls.local[0] + "?" + params);
  const frame = page.frameLocator(".preview-frame");
  const note = frame.getByPlaceholder("Editing note");
  const input = page.getByRole("textbox", { name: "Local preview address" });
  await page.locator(".project-name:not(.none)").waitFor();
  await frame.getByText("Hello from the preview.").waitFor();
  await page.locator(".chat-input").fill("Show a preview");
  await page.keyboard.press("Enter");
  const link = page.locator(".msg.assistant .chat-link");
  await link.waitFor().catch(async err => {
    console.error((await page.locator("body").innerText()).slice(-750), errors);
    throw err;
  });
  await page.locator(".send-btn:not(.stop)").waitFor({ state: "attached" });
  assert.deepEqual(requests, []);
  assert.equal(await page.locator(".preview-recent option").count(), 2);
  await link.click();
  await note.fill("Keep this draft");
  assert.equal(await input.inputValue(), address);

  const split = page.getByRole("button", { name: "Split editor and preview" });
  await split.click();
  const divider = page.getByRole("separator", { name: "Editor width" });
  await divider.press("ArrowLeft");
  assert.equal(await divider.getAttribute("aria-valuenow"), "58");
  await divider.press("Enter");
  assert.equal(await divider.getAttribute("aria-valuenow"), "60");
  await page.locator(".node").filter({ hasText: "app.js" }).click();
  await page.locator(".cm-line").filter({ hasText: "console" }).waitFor();
  await page.keyboard.insertText("// draft ");
  await page.locator(".file-select[aria-label*='unsaved']").waitFor();
  const editor = await page.locator(".files-editor").boundingBox();
  const preview = await page.locator(".preview-frame").boundingBox();
  assert.ok(editor.x + editor.width <= preview.x + 1 && preview.width >= 300);
  await page.locator(".tab[aria-label=Preview]").click();
  await page.locator(".tab[aria-label=Files]").click();
  assert.match(await page.locator(".cm-content").innerText(), /draft/);
  await split.click();
  await page.locator(".save-file").click();
  await page.locator(".save-file:disabled").waitFor();
  assert.equal(await note.inputValue(), "Keep this draft");
  assert.deepEqual(requests, ["/demo?item=1"]);

  await page.getByRole("button", { name: "Back to chat" }).click();
  await page.keyboard.press("Control+Shift+p");
  await input.fill("http://localhost.example.org");
  await input.press("Enter");
  await page.locator(".preview-error").waitFor();
  assert.equal(await note.inputValue(), "Keep this draft");
  await input.press("Escape");
  assert.equal(await input.inputValue(), address);
  const loaded = page.waitForResponse(response => response.url() === address.split("#")[0]);
  await page.getByRole("button", { name: "Reload preview" }).click();
  await loaded;
  assert.equal(await note.inputValue(), "");
  assert.equal(await page.locator(".preview-frame").getAttribute("src"), address);
  await page.getByRole("button", { name: "Back to project" }).click();
  await frame.getByText("Hello, world.").waitFor();
  await page.locator(".preview-recent select").selectOption(address);
  await note.waitFor();
  await page.locator(".conv-project .row").click();
  await frame.getByText("Hello, world.").waitFor();
  assert.equal(await input.inputValue(), "");
  assert.deepEqual(errors, []);
});
