// Opens the Windows exe on a copy of sample/ and drives its web view over the
// DevTools protocol. Usage: node smoke-windows.mjs <exe> <screenshot dir>
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [exe, outDir] = process.argv.slice(2).map((p) => path.resolve(p));
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(outDir, { recursive: true });

async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  do {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(150);
  } while (Date.now() < end);
  throw new Error(`timed out: ${what} (last: ${last})`);
}
const powershell = (cmd) => execFileSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" });
const desktopShot = () => powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
  $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height;
  [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $i.Save('${path.join(outDir, "desktop.png")}')`);
const ok = (what) => console.log("ok  ", what);

if (/VCRUNTIME140|MSVCP140/i.test(fs.readFileSync(exe, "latin1"))) {
  throw new Error("the exe needs the Visual C++ redistributable, so it isn't portable");
}
ok("no Visual C++ runtime needed");

// A space in the path, because that is where path handling tends to break.
const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quickmd-")), "my notes");
fs.cpSync("sample", folder, { recursive: true });

const app = spawn(exe, [path.join(folder, "README.md")], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
  stdio: "inherit",
});

let failed = false;
try {
  const page = await until("web view to start", async () => {
    if (app.exitCode !== null) throw new Error(`app exited with ${app.exitCode}`);
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    return targets.find((t) => t.type === "page");
  }, 30000);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const send = (method, params = {}) => new Promise((res, rej) => {
    waiting.set(++id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot");
    fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(data, "base64"));
  };
  const ctrl = (key, code) => send("Input.dispatchKeyEvent", {
    type: "rawKeyDown", modifiers: 2, key, code: "Key" + key.toUpperCase(), windowsVirtualKeyCode: code,
  });
  const selected = `document.querySelector(".row.file.selected")?.dataset.path`;
  const isOpen = (file) => until(`${file} to open`, async () => (await js(selected))?.endsWith("\\my notes\\" + file));

  await isOpen("README.md");
  ok("opens the file it was launched with");
  await until("images to load", () => js(`(() => { const i = [...document.querySelectorAll("#content img")];
    return i.length > 0 && i.every((x) => x.complete && x.naturalWidth > 0); })()`));
  ok("local images load");
  if (!(await js(`document.getElementById("toggle-sidebar").title`)).includes("Ctrl+Shift+L")) throw new Error("Mac shortcut labels");
  ok("Windows shortcut labels");
  await shot("readme");
  desktopShot();

  await js(`[...document.querySelectorAll("#content a")].find((a) => a.getAttribute("href").includes("guides/code.md")).click()`);
  await isOpen("guides\\code.md");
  ok("links between documents open");

  await ctrl("f", 70);
  await until("search box", () => js(`!document.getElementById("search").hidden`));
  await send("Input.insertText", { text: "mermaid" });
  const heads = await until("search results", () => js(`[...document.querySelectorAll(".sr-file")].map((e) => e.textContent).join("|")`));
  if (heads.includes(":")) throw new Error("search shows full paths: " + heads);
  ok("Ctrl+F searches the folder: " + heads);
  await shot("search");
  await js(`document.querySelector(".sr-hit").click()`);
  await until("search to close", () => js(`document.getElementById("search").hidden`));

  await js(`[...document.querySelectorAll(".row.file")].find((r) => r.dataset.path.endsWith("typography.md")).click()`);
  await isOpen("guides\\typography.md");
  fs.appendFileSync(path.join(folder, "guides", "typography.md"), "\n\nLive update marker.\n");
  await until("live reload", () => js(`document.getElementById("content").textContent.includes("Live update marker")`));
  ok("edits on disk show up");
  fs.renameSync(path.join(folder, "guides", "typography.md"), path.join(folder, "renamed.md"));
  await isOpen("renamed.md");
  ok("a moved file is followed");
  ws.close();
} catch (e) {
  failed = true;
  console.error("FAIL", e);
  try {
    desktopShot();
    console.error(powershell(`Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' OR Name='Quick MD.exe'" |
      ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`));
  } catch (e2) { console.error("no diagnostics:", e2.message); }
} finally {
  app.kill();
}
process.exit(failed ? 1 : 0);
