// bun run build:web && bun scripts/library-files-smoke.ts — 隔离数据根、两个独立本机 Chrome profile。
import { launchCdp, type Cdp } from "./cdp.ts";
import { prepareRoot, isolatedEnv, freePort } from "../test/daemon-fixture.ts";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "library-chrome-"));
const dirs = prepareRoot(root);
const port = await freePort();
const base = "http://127.0.0.1:" + port;
const vault = join(root, "vault");
mkdirSync(join(vault, "notes"), { recursive: true });
writeFileSync(join(vault, "notes", "sample.md"), "# Library note\n\nHello from the original note");
writeFileSync(join(dirs.config, "config.json"), JSON.stringify({ vault: { root: vault }, share: { root: join(root, "shares") }, lang: "zh" }));
const env = isolatedEnv(dirs, { OWNWARD_TEST: "1", OWNWARD_TEST_PORT: String(port) });
const seed = Bun.spawnSync([process.execPath, "-e", 'import {publishShare} from "./src/share.ts";publishShare({title:"Library fixture",html:"<p>original share</p>",visibility:"private"})'], { env });
assert.equal(seed.exitCode, 0, seed.stderr.toString());
const start = () => Bun.spawn([process.execPath, "src/daemon.ts"], { env, stdout: "ignore", stderr: "inherit" });
let daemon = start();
const tabs: Cdp[] = [];
async function wait(test: () => Promise<unknown>, label: string) {
  for (let i = 0; i < 240; ++i) {
    if (await test()) return;
    await Bun.sleep(125);
  }
  throw new Error("timeout " + label);
}
const ready = () => wait(() => fetch(base + "/api/state").then(r => r.ok).catch(() => false), "daemon");
async function click(c: Cdp, selector: string) {
  await wait(() => c.ev(`(()=>{const el=[...document.querySelectorAll('${selector}')].find(x=>x.offsetWidth && !x.disabled);if(!el)return false;el.click();return true})()`), selector);
}
async function setFiles(c: Cdp, names: string[], selector = ".lib-files input[type=file]") {
  const doc = await c.send("DOM.getDocument");
  const { nodeId } = await c.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
  assert(nodeId);
  await c.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => join(root, name)) });
}
const shown = (c: Cdp, name: string) => wait(() => c.ev(`!!document.querySelector('.lib-file-item a[download="${name}"]')`), name);
async function hash(path: string) {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const buffer of Bun.file(path).stream()) hasher.update(buffer);
  return hasher.digest("hex");
}
async function download(c: Cdp, name: string) {
  const dest = join(root, "saved", name);
  await shown(c, name);
  await click(c, `.lib-file-item a[download="${name}"]`);
  await wait(async () => existsSync(dest) && statSync(dest).size === statSync(join(root, name)).size, "download " + name);
  const digest = await hash(dest);
  assert.equal(digest, await hash(join(root, name)));
  console.log("SHA-256 OK", name, statSync(dest).size, digest.slice(0, 12));
}

// DOM 冒烟只验证状态。在真实布局里还要确保列表和分割条让出整列、全局导航不动。
async function checkSidebar(c: Cdp, main: string, mobile: boolean) {
  if (mobile) {
    assert.equal(await c.ev('!!document.querySelector(".lib-page .nx-sidebar-toggle, .lib-body .nx-split-handle")'), false);
    return;
  }
  const measure = () => c.ev<Record<"rail" | "side" | "body" | "main" | "handle", number>>(`(() => {
    const width = selector => document.querySelector(selector)?.offsetWidth || 0;
    return { rail: width(".nx-slim-rail"), side: width("#lib-sidebar"), body: width(".lib-body"),
      main: width("${main}"), handle: width(".lib-body .nx-split-handle") };
  })()`);
  const before = await measure();
  assert(before.rail > 0 && before.side > 0 && before.handle > 0 && before.main > 0);
  assert.equal(before.side + before.main, before.body);
  await click(c, '[data-act="collapse-library-nav"]');
  assert.deepEqual(await measure(), { ...before, main: before.body, side: 0, handle: 0 });
  await click(c, '[data-act="expand-library-nav"]');
  assert.deepEqual(await measure(), before);
}

async function open(mobile: boolean) {
  const c = await launchCdp();
  tabs.push(c);
  await c.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: join(root, "saved") });
  if (mobile) {
    await c.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await c.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  }
  await c.send("Page.navigate", { url: base + "/?tab=today" });
  if (mobile) {
    await click(c, ".nx-m-more .nx-more-btn");
    await click(c, '.nx-more-item[data-key="notes"]');
  } else await click(c, '[data-nav-key="notes"]');
  // 另一端读过的笔记可能按最近访问记录自动打开，手机详情态会隐藏列表。
  await wait(() => c.ev(`(() => {
    if (document.body.innerText.includes("Hello from the original note")) return true;
    const row = document.querySelector(".nt-row");
    if (!row?.offsetWidth) return false;
    row.click();
    return true;
  })()`), "note list");
  await wait(() => c.ev('document.body.innerText.includes("Hello from the original note")'), "note");
  await checkSidebar(c, ".nt-main", mobile);
  await click(c, '[data-lib-tab="shares"]');
  await click(c, ".lib-sh-row");
  await wait(() => c.ev('document.querySelector(".lib-sh-title")?.innerText === "Library fixture"'), "share");
  await checkSidebar(c, ".lib-sh-main", mobile);
  await click(c, '[data-lib-tab="files"]');
  await wait(() => c.ev('!!document.querySelector(".lib-files")'), "files");
  await checkSidebar(c, ".lib-file-main", mobile);
  assert.equal(await c.ev('document.querySelectorAll(".lib-file-mobile").length'), 2);
  assert.equal(await c.ev('!!document.querySelector(".lib-file-mobile").offsetWidth'), mobile);
  assert.equal(await c.ev('document.querySelector(".lib-files").scrollWidth <= document.querySelector(".lib-files").clientWidth'), true);
  console.log(mobile ? "mobile" : "desktop", "navigation, notes, shares, files OK");
  return c;
}
try {
  await ready();
  const d = await open(false), m = await open(true);
  const big = "电脑 100MiB.zip", plus = "mobile-100MiB+1.bin", png = "相册.png";
  const size = 100 * 1024 * 1024;
  const data = Buffer.alloc(size + 1);
  for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  writeFileSync(join(root, big), data.subarray(0, size));
  writeFileSync(join(root, plus), data);
  copyFileSync("web/public/icon-192.png", join(root, png));
  await d.send("Network.enable");
  await d.send("Network.setBlockedURLs", { urls: ["*/api/library/files/*?offset=4194304"] });
  await setFiles(d, [big, png]);
  await shown(d, png);
  await wait(() => d.ev('!!document.querySelector(".lib-file-error")'), "failure");
  console.log("interruption:", await d.ev('document.querySelector(".lib-file-error").innerText'));
  await d.send("Network.setBlockedURLs", { urls: [] });
  await click(d, ".lib-file-line:has(.lib-file-error) button");
  await shown(d, big);
  assert.equal(await d.ev('document.querySelectorAll(".lib-file-item").length'), 2);
  await click(m, ".lib-file-actions .ghost");
  await download(m, big);
  await click(m, ".lib-file-item button");
  await wait(() => m.ev('document.querySelector(".lib-file-preview img")?.naturalWidth > 0'), "image");
  await setFiles(m, [plus]);
  await shown(m, plus);
  await d.ev(`(()=>{const dt=new DataTransfer();dt.items.add(new File(["drop"],"drop.docx"));document.querySelector(".lib-files").dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:dt}))})()`);
  await shown(d, "drop.docx");
  await download(d, plus);
  const path = await d.ev<string>('document.querySelector("a[download=\\"相册.png\\"]").pathname');
  const id = path.split("/").at(-2)!;
  const check = (c: Cdp) => c.ev<number[]>(`Promise.all(["","/${id}/preview","/${id}/download","/${id}?offset=0"].map((p,i)=>fetch("/api/library/files"+p,i===3?{method:"POST",body:"x",headers:{"Content-Type":"application/octet-stream","X-File-Size":"1","X-File-Name":"a"}}:{}).then(r=>r.status)))`);
  const meta = join(dirs.data, "library-files", id, "meta.json");
  const own = readFileSync(meta, "utf8");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(own), owner: crypto.randomUUID() }));
  assert.deepEqual(await check(d), [200, 404, 404, 404]);
  assert(await d.ev(`fetch("/api/library/files").then(r=>r.json()).then(r=>!r.files.some(f=>f.id==="${id}"))`));
  writeFileSync(meta, own);
  await d.send("Network.clearBrowserCookies");
  assert.deepEqual(await check(d), [401, 401, 401, 401]);
  console.log("foreign ownership and anonymous checks OK");
  daemon.kill("SIGKILL"); await daemon.exited;
  daemon = start(); await ready();
  await m.send("Page.reload", { ignoreCache: true });
  await Bun.sleep(750);
  await shown(m, "drop.docx");
  assert.equal(await m.ev('document.querySelectorAll(".lib-file-item").length'), 4);
  for (const c of tabs) assert.deepEqual(c.takeExceptions(), []);
  console.log("restart OK");
} catch (error) {
  for (const c of tabs) console.error(await c.ev("document.body.innerText.slice(-700)"), c.takeErrors());
  console.error(readdirSync(root));
  throw error;
} finally {
  daemon.kill("SIGKILL"); await daemon.exited;
  await Promise.all(tabs.map(c => c.close()));
  rmSync(root, { recursive: true, force: true });
}
