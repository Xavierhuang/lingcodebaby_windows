// Browser checks with an in-memory project, scripted agent and simulated
// dictation. Only the Tauri bridge is mocked. PDF.js runs its real worker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { samplePdf } from "./sample-pdf.mjs";

test("chat, composer and file review", async t => {
  process.env.VITE_MOCK_TAURI = "1";
  const vite = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
  });
  await vite.listen();
  t.after(() => vite.close());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const folder = "C:/Users/dev/Projects/lingcut";
  const page = await browser.newPage({
    viewport: { width: 1320, height: 830 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => { console.error(error); errors.push(error.message); });
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const $ = selector => page.locator(selector);
  const input = $(".chat-input");
  const mic = $(".dictate");
  const picker = $(".attachment-picker");
  const review = $(".tab[aria-label=Review]");
  const disk = name => page.evaluate(async path => {
    const { api } = await import("/src/api.ts");
    return api.readFile(path).catch(() => null);
  }, folder + "/" + name);
  const screenshot = async name => {
    if (process.env.LCB_SCREENSHOTS) {
      await page.screenshot({path: join(process.env.LCB_SCREENSHOTS, name + ".png"), animations: "disabled"});
    }
  };
  const open = async appearance => {
    await page.goto(vite.resolvedUrls.local[0] + "?" + new URLSearchParams({folder, appearance, mockcode: "1"}));
    await $(".msg.assistant").waitFor();
  };
  const send = async () => {
    await input.fill("Change the greeting to Hello, world. Show me the code.");
    await input.press("Enter");
    await $(".send-btn.stop").waitFor();
    await $(".send-btn:not(.stop)").waitFor();
    await $(".review-count").waitFor();
  };
  await open("light");
  await t.test("streaming bursts batch scroll updates, without pulling a reader down", async () => {
    const result = await page.evaluate(async () => {
      const { ChatPanel } = await import("/src/chat.ts");
      const root = document.createElement("div");
      root.style.cssText = "position:fixed;left:-10000px;top:0;width:480px;height:400px;display:flex;flex-direction:column";
      document.body.appendChild(root);
      try {
        const panel = new ChatPanel(root);
        const scroll = root.querySelector(".chat-scroll");
        let top = 0, writes = 0;
        Object.defineProperty(scroll, "scrollTop", {
          configurable: true, get: () => top, set: value => { top = value; writes++; },
        });
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        for (let i = 0; i < 8; i++) panel.streamDelta("chunk ");
        const immediate = writes;
        await settle();
        const batched = writes;
        writes = 0;
        panel.streamDelta("next");
        top = top === 0 ? 40 : 0; // simulate a scroll before its DOM scroll event is delivered
        await settle();
        const manual = writes;
        writes = 0;
        panel.streamDelta("pending");
        panel.resetTranscript();
        await settle();
        return { immediate, batched, manual, reset: writes };
      } finally { root.remove(); }
    });
    assert.deepEqual(result, { immediate: 0, batched: 1, manual: 0, reset: 0 });
  });
  await t.test("consent, cancellation, insertion and new chat during dictation", async () => {
    await input.fill("Please");
    await mic.click();
    await $(".modal-cancel").click();
    assert.equal(await mic.getAttribute("aria-pressed"), "false");
    await mic.click();
    await $(".modal-ok").click();
    await $(".dictate[aria-pressed=true]").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(700);
    assert.equal(await input.inputValue(), "Please");
    await input.press("End");
    await mic.click();
    await $(".dictate[aria-pressed=false]").waitFor();
    assert.equal(await input.inputValue(), "Please Show me the changes");
    assert.equal(await $(".msg.user").count(), 1);
    await input.fill("");
    await mic.click();
    await $(".btn.new").click();
    await page.waitForTimeout(700);
    assert.equal(await input.inputValue(), "");
    assert.equal(await $(".msg.user").count(), 0);
    assert.equal(await mic.getAttribute("aria-pressed"), "false");
  });
  await t.test("extract a real PDF locally and remove queued files", async () => {
    const name = ".lingcode/attachments/queued-1.txt";
    await picker.setInputFiles({name:"brief.pdf", mimeType:"application/pdf", buffer:samplePdf()});
    const remove = page.getByRole("button", {name: "Remove brief.pdf"});
    await remove.waitFor().catch(async err => {
      console.error(await $(".msg.note").allTextContents(), errors);
      throw err;
    });
    assert.equal(await disk(name), "Review goals");
    await remove.click();
    await page.waitForFunction(async path => {
      const {api} = await import("/src/api.ts");
      return api.readFile(path).then(() => false, () => true);
    }, folder + "/" + name);
    await picker.setInputFiles({name:"notes.txt", mimeType:"text/plain", buffer:Buffer.from("Draft")});
    await page.getByRole("button", {name:"Remove notes.txt"}).waitFor();
    await input.press("Escape");
    assert.equal(await $(".attach-chip").count(), 0);
  });
  await t.test("copy highlighted code and restore only an eligible edit", async () => {
    await send();
    const card = $(".msg.assistant .code-card");
    await card.locator(".tok-keyword").waitFor();
    assert.equal(await $(".msg.assistant strong").innerText(), "greeting");
    await card.locator(".copy-code").click();
    await card.getByText("Copied").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
      "const message = \"Hello, world.\";\ndocument.querySelector(\"p\").textContent = message;\n");
    await review.click();
    await $(".undo-review").waitFor();
    assert.match(await disk("index.html"), /Hello, world/);
    await screenshot("chat-review-light");
    await $(".undo-review").click();
    await $(".modal-cancel").click();
    assert.match(await disk("index.html"), /Hello, world/);
    await $(".undo-review").click();
    await $(".modal-ok").click();
    await $(".undo-review").waitFor({state:"detached"});
    assert.match(await disk("index.html"), /Hello from the preview/);
    await $(".tab[aria-label=Files]").click();
    await $(".cm-line").filter({hasText:"Hello from the preview"}).waitFor();
  });
  await t.test("protect an open draft from Undo and preserve it on Keep", async () => {
    await open("dark");
    await review.click();
    assert.equal(await $(".undo-review").count(), 0);
    await send();
    await review.click();
    await $(".review-file .name").first().click();
    await $(".cm-line").filter({hasText:"Hello, world"}).waitFor();
    await $(".cm-content").click();
    await page.keyboard.insertText("unsaved draft");
    await $(".file-select[aria-label*='unsaved']").waitFor();
    await review.click();
    await $(".undo-review").click();
    await $(".modal-ok").click();
    await page.getByText(/Save or discard your open draft/).waitFor();
    await $(".modal-ok").click();
    await screenshot("chat-review-dark");
    await $(".keep-review").click();
    await $(".keep-review").waitFor({state:"detached"});
    assert.match(await disk("index.html"), /Hello, world/);
    await $(".tab[aria-label=Files]").click();
    assert.match(await $(".cm-content").innerText(), /unsaved draft/);
  });
  await t.test("a queued follow-up leaves the next draft and attachment alone", async () => {
    await open("light");
    await input.fill("First request");
    await input.press("Enter");
    await $(".send-btn.stop").waitFor();
    await input.fill("Follow up");
    await input.press("Enter");
    await $(".attach-chip.queued").waitFor();
    await input.fill("Still drafting");
    await picker.setInputFiles({name:"later.txt", mimeType:"text/plain", buffer:Buffer.from("Save for later")});
    const chip = page.getByRole("button", {name:"Remove later.txt"});
    await chip.waitFor();
    await $(".msg.user").filter({hasText:"Follow up"}).waitFor();
    await $(".send-btn:not(.stop)").waitFor();
    assert.equal(await input.inputValue(), "Still drafting");
    assert.ok(await chip.isVisible());
    assert.equal(await $(".msg.user").count(), 3);
  });
  assert.deepEqual(errors, []);
});
