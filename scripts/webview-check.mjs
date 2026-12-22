// Added only to a temporary copy of dist on the GitHub Windows runner.
// fixture is supplied by windows-smoke.mjs. No live agent, account or mic.
const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
const write = (path, contents) => invoke("write_text_file", {path, contents});
const report = (step, extra = {}) => write(fixture.result, JSON.stringify({ step, ...extra }));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const $ = selector => document.querySelector(selector);
function check(condition, message) {
  if (!condition) throw new Error(message);
}
function visible(selector) {
  return $(selector)?.getBoundingClientRect().width > 0;
}
async function waitFor(condition, message) {
  for (let i = 0; i < 120; ++i) {
    if (condition()) return;
    await delay(75);
  }
  throw new Error(message);
}

async function run() {
  const passed = [];
  await report("WebView2 loaded. " + navigator.userAgent);
  await waitFor(() => visible(".conv-foot"), "Conversation list did not render");
  check($(".conv-foot").textContent.trim() === "LingCodeBaby 1.8.1", "Unexpected app version");
  const models = [...document.querySelectorAll(".model-select option")];
  for (const [id, text] of [["claude-opus-5-6", "Opus 5.6"], ["claude-sonnet-5-6", "Sonnet 5.6"]]) {
    check(models.some(row => row.value === id && row.textContent.includes(text)), "Missing " + text);
  }
  passed.push("Opus 5.6 and Sonnet 5.6 in the composer");
  check(visible(".attach-button") && visible(".dictate"), "Missing attachment or dictation button");
  $(".dictate").click();
  check($(".modal-ok")?.textContent === "Start dictation", "Missing microphone consent");
  $(".modal-cancel").click();
  check($(".dictate").getAttribute("aria-pressed") === "false", "Dictation should stay off");
  passed.push("app launch, attachment button and microphone consent");
  await report("Loading loopback preview");
  const messages = [];
  window.addEventListener("message", e => {
    if (e.origin === fixture.origin && e.source === $(".preview-frame").contentWindow) messages.push(e.data);
  });
  $(".preview-address input").value = fixture.origin + "/app?demo=1#top";
  $(".preview-address").requestSubmit();
  await waitFor(() => messages.includes("loaded"), "Local preview did not load");
  $(".split-view").click();
  await waitFor(() => visible(".cm-editor") && visible(".preview-frame"), "Split editor did not render");
  $(".preview-frame").contentWindow.postMessage("draft", fixture.origin);
  await waitFor(() => messages.includes("Keep this"), "Preview lost its draft");
  $(".expand-editor").click();
  $(".project-home").click();
  check(visible(".chat-input") && !$(".preview-address input").value, "Return to chat failed");
  passed.push("local preview, split editor, preserved draft and return to chat");

  await report("Testing PDF module in WebView2");
  const { extractPdf } = await import("/assets/" + fixture.pdf);
  const text = await extractPdf(new Uint8Array(fixture.bytes).buffer);
  check(new TextDecoder().decode(text) === "Review goals", "Could not extract selectable PDF text");
  passed.push("bundled PDF text extraction");

  await report("Testing Windows file review on a temporary project");
  const turn = await invoke("review_begin", {folder:fixture.folder});
  await write(fixture.file, "const title = 'after';\r\n");
  const [item] = await invoke("review_finish", {turn, files:[fixture.file]});
  check(item?.file === "src/hello.ts" && item.diff.includes("after"), "No actionable Windows file diff");
  await invoke("review_resolve", {id:item.id, undo:true});
  passed.push("native review and Undo over Tauri IPC");
  await report("PASS " + passed.join(" | "), {done:true});
}
run().catch(error => report("FAILED", {error: String(error) + "\n" + (error?.stack || "")}));
