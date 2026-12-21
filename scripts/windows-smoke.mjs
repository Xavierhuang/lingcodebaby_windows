// Only the child app in this disposable Windows job has a local test port.
// No real microphone, credentials, paid model calls or installer are used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

test("packaged frontend opens and displays a local site inside WebView2", {timeout: 90000}, async t => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.TEST_ENVIRONMENT, "github-hosted");
  assert.equal(process.platform, "win32");
  const prefs = join(process.env.APPDATA, "com.lingcodebaby.app");
  await mkdir(prefs, {recursive: true});
  await writeFile(join(prefs, "prefs.json"), JSON.stringify({
    model: "lingmodel", play_sounds: false, onboarding_complete: true,
  }), {flag: "wx"});
  const server = createServer((_, res) => {
    res.writeHead(200, {"Content-Type": "text/html"});
    res.end("<h1>Local preview ready</h1><input placeholder='Draft'>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const proc = spawn("src-tauri/target/debug/lingcodebaby.exe", [], {
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: join(process.env.RUNNER_TEMP, "lingcode-webview-test"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9224 --remote-debugging-address=127.0.0.1",
    },
    stdio: "inherit",
  });
  t.after(() => {
    if (proc.exitCode === null) {
      try {
        console.log(execFileSync("powershell.exe", ["-NoProfile", "-Command",
          "Get-Process lingcodebaby,msedgewebview2 -ErrorAction SilentlyContinue | Format-Table Id,ProcessName,MainWindowTitle; exit 0"], {encoding: "utf8"}));
      } catch { /* best effort */ }
      proc.kill();
    }
  });
  const endpoint = "http://127.0.0.1:9224";
  for (let i = 0; i < 90; i++) {
    assert.equal(proc.exitCode, null, "LingCodeBaby exited during startup");
    if (await fetch(endpoint + "/json/version").then(r => r.ok).catch(() => false)) break;
    await delay(400);
  }
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 12000 });
  t.after(() => browser.close());
  const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].waitForEvent("page", {timeout: 12000});
  console.log("WebView2 page", page.url());
  page.on("pageerror", error => console.error(error.message));
  page.on("console", msg => { if (msg.type() === "error") console.error(msg.text()); });
  page.setDefaultTimeout(12000);
  await page.getByText("LingCodeBaby 1.8.0", {exact: true}).waitFor();
  console.log("Loaded LingCodeBaby 1.8.0 in WebView2", browser.version());
  await page.getByRole("button", {name: "Attach files"}).waitFor();
  await page.getByRole("button", {name: "Dictate a message"}).click();
  await page.getByText("Start dictation", {exact: true}).waitFor();
  await page.locator(".modal-cancel").click();
  assert.equal(await page.locator(".dictate").getAttribute("aria-pressed"), "false");
  console.log("PASS attachment button and Windows dictation prompt without microphone access");
  const input = page.getByRole("textbox", { name: "Local preview address" });
  await input.fill("http://127.0.0.1:" + server.address().port + "/app?demo=1#top");
  await input.press("Enter");
  const frame = page.frameLocator(".preview-frame");
  await frame.getByText("Local preview ready").waitFor();
  await frame.getByPlaceholder("Draft").fill("Keep this");
  await page.locator(".split-view").click();
  await page.locator(".cm-editor").waitFor();
  assert.equal(await frame.getByPlaceholder("Draft").inputValue(), "Keep this");
  await page.locator(".expand-editor").click();
  await page.locator(".chat-input").waitFor();
  await page.locator(".project-home").click();
  assert.equal(await input.inputValue(), "");
  console.log("PASS native local preview, split editor, preserved page state and return to chat");
});
