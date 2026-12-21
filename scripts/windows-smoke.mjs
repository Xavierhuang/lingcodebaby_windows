// Only a disposable CI build includes the test module. The shipping frontend,
// Tauri config and app permissions are unchanged. No debugging port is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join, relative } from "node:path";
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { samplePdf } from "./sample-pdf.mjs";

test("Windows x64 app with a bundled WebView2 test module", async t => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.TEST_ENVIRONMENT, "github-hosted");
  assert.equal(process.platform, "win32");
  const temp = await mkdtemp(join(process.env.RUNNER_TEMP, "lingcode-smoke-"));
  // Tauri tries URL deserialization before PathBuf. A Windows drive letter
  // in frontendDist can be parsed as a URL scheme, leaving no embedded assets.
  await mkdir("src-tauri/target", {recursive:true});
  const dist = await mkdtemp("src-tauri/target/smoke-dist-");
  const frontendDist = relative("src-tauri", dist).replaceAll("\\", "/");
  const folder = join(temp, "workspace");
  const file = join(folder, "src", "hello.ts");
  const result = join(temp, "result.json");
  await mkdir(join(folder, "src"), {recursive:true});
  await writeFile(file, "const title = 'before';\r\n");
  const prefs = join(process.env.APPDATA, "com.lingcodebaby.app");
  await mkdir(prefs, {recursive:true});
  await writeFile(join(prefs, "prefs.json"), JSON.stringify({
    model: "lingmodel", play_sounds: false, onboarding_complete: true,
  }), {flag: "wx"});

  let requests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/app?demo=1") requests++;
    res.writeHead(200, {"Content-Type":"text/html", "Cache-Control":"no-store"});
    res.end('<input placeholder="Draft"><script>' +
      'const draft = document.querySelector("input"); draft.value = "Keep this";' +
      'onmessage = e => { if (e.source === parent) parent.postMessage(draft.value, e.origin) };' +
      'parent.postMessage("loaded", "*");</script>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  await cp("dist", dist, {recursive:true});
  const pdf = (await readdir(join(dist, "assets"))).find(name => /^pdf-text-.*\.js$/.test(name));
  assert.ok(pdf, "Built PDF module is missing");
  const config = {folder, file, result, origin, pdf, bytes:[...samplePdf()]};
  const index = await readFile(join(dist, "index.html"), "utf8");
  const script = await readFile("scripts/webview-check.mjs", "utf8");
  await writeFile(join(dist, "webview-check.js"), "const fixture = " + JSON.stringify(config) + ";\n" + script);
  await writeFile(join(dist, "index.html"), index.replace("</body>", '<script type="module" src="/webview-check.js"></script></body>'));

  execFileSync("cargo", ["build", "--locked", "--features", "tauri/custom-protocol"], {
    cwd: "src-tauri", stdio: "inherit",
    env: { ...process.env, TAURI_CONFIG: JSON.stringify({build:{frontendDist}}) },
  });
  const executable = "src-tauri/target/debug/lingcodebaby.exe";
  assert.ok((await readFile(executable)).includes("webview-check.js"), "WebView2 test assets were not embedded");
  const proc = spawn(executable, [], {
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(temp, "webview") },
    stdio: "inherit",
  });
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  const deadline = Date.now() + 60000;
  let progress;
  while (Date.now() < deadline) {
    assert.equal(proc.exitCode, null, "LingCodeBaby exited during startup");
    let status;
    try { status = JSON.parse(await readFile(result, "utf8")); }
    catch (e) {
      if (e.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
    if (status && progress !== status.step) console.log(status.step);
    if (status) progress = status.step;
    if (status?.error) assert.fail(status.error);
    if (status?.done) {
      assert.equal(requests, 1, "Preview unexpectedly reloaded");
      assert.equal(await readFile(file, "utf8"), "const title = 'before';\r\n");
      return;
    }
    await delay(150);
  }
  execFileSync("powershell.exe", ["-NoProfile", "-Command", [
    "Add-Type -AssemblyName UIAutomationClient",
    "$app = Get-Process -Id " + proc.pid,
    "$app | Format-Table ProcessName,MainWindowTitle,Responding",
    "$root = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)",
    "$root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) | Select-Object -First 30 | ForEach-Object { $_.Current.Name }",
  ].join("; ")], {stdio:"inherit"});
  assert.fail("WebView2 timed out at " + (progress || "startup"));
});
