// bun scripts/private-share-smoke.ts — 本机 Google Chrome 独立 profile + 临时实例，真实 Strict Cookie、页面点击与弹窗。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import { launchCdp, type Cdp } from "./cdp.ts";

const root = mkdtempSync(join(tmpdir(), "ownward-private-smoke-"));
const dirs = prepareRoot(root), port = await freePort(), upstream = "http://127.0.0.1:" + port;
const visits: { path: string; dest: string; site: string; auth: boolean; status: number }[] = [];
let loginPosts = 0;
// 全程走远程分支（包括新标签），避免在回环直连免鉴权下假绿。
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/api/auth/session" && req.method === "POST") loginPosts++;
  const headers = new Headers(req.headers);
  headers.set("x-forwarded-for", "203.0.113.17");
  headers.set("x-forwarded-host", url.host);
  const res = await fetch(upstream + url.pathname + url.search, { method: req.method, headers, redirect: "manual" });
  if (url.pathname.startsWith("/share/")) visits.push({
    path: url.pathname, dest: headers.get("sec-fetch-dest") || "", site: headers.get("sec-fetch-site") || "",
    auth: !!headers.get("cookie")?.includes("ownward_token="), status: res.status,
  });
  return res;
} });
const base = "http://127.0.0.1:" + proxy.port;
const site = join(root, "site");
mkdirSync(join(site, "docs"), { recursive: true });
writeFileSync(join(dirs.config, "config.json"), JSON.stringify({
  vault: { root: join(root, "vault") }, dashboard: { listen: "all", port },
  share: { root: join(root, "shares") }, notify: { workbenchUrl: base },
}));
const env = isolatedEnv(dirs, { OWNWARD_TEST: "1" });
const seed = `
  import { publishShare } from ${JSON.stringify(join(import.meta.dir, "../src/share.ts"))};
  import { writeFileSync } from "fs";
  const page = href => '<!doctype html><a style="display:block;height:150px" href="'+href+'" target="_blank" rel="noopener">Next</a>';
  const make = (title, data) => publishShare({title,visibility:"private",...data}).url;
  const last = make("Last",{html:"<h1>End</h1>"});
  writeFileSync("site/docs/index.html", page(last+"#end"));
  writeFileSync("site/index.html", page("docs/"));
  const second = make("Directory",{sourcePath:${JSON.stringify(site)}});
  const first = make("First",{html:page(second+"#part")});
  writeFileSync("fixture.json",JSON.stringify({first,second,last}));
`;
const seeded = Bun.spawnSync([process.execPath,"-e",seed], { cwd: root, env });
assert.equal(seeded.exitCode, 0, seeded.stderr.toString());
const { first, second, last } = JSON.parse(readFileSync(join(root, "fixture.json"), "utf8"));
const daemon = Bun.spawn([process.execPath, "-e", 'import { startServer } from "./src/server.ts"; startServer();'], {env, stdout:"ignore",stderr:"inherit"});
let c: Cdp;
async function until(check: () => Promise<unknown>, name: string) {
  for (let i = 0; i < 120; ++i) {
    if (await check()) return;
    await Bun.sleep(80);
  }
  throw new Error("timeout " + name + " " + JSON.stringify(visits.map(({dest,site,auth,status}) => ({dest,site,auth,status}))));
}
async function click(selector: string) {
  const point = await c.ev<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await c.send("Input.dispatchMouseEvent", {type, ...point, button:"left", clickCount:1});
  }
}
try {
  await until(() => fetch(upstream + "/api/state").then(r => r.ok).catch(() => false), "server");
  c = await launchCdp();
  await c.open(first + "#team=sample", {waitMs:100});
  assert.equal(visits[0]?.status, 401);
  assert.equal(await c.ev("!!document.querySelector('#share-login') && !document.querySelector('iframe,input')"), true);
  await click("#share-login");
  await until(() => c.ev("location.pathname==='/auth/share' && !!document.querySelector('input')"), "login");
  const key = readFileSync(join(dirs.data, "secrets/api-token.txt"), "utf8").trim();
  await c.send("Input.insertText", { text: "invalid-test-key" });
  await click("button[type=submit]");
  await until(() => c.ev("!!document.querySelector('#error')?.textContent && !document.querySelector('button').disabled"), "retry");
  assert.equal(loginPosts, 1);
  await c.send("Input.insertText", { text: key });
  await click("button[type=submit]");
  await until(() => c.ev("!!document.querySelector('iframe')"), "return");
  assert.equal(loginPosts, 2);
  assert.equal(await c.ev("location.hash === '#team=sample' && document.querySelector('iframe').src.endsWith('#team=sample')"), true);
  assert.equal(await c.ev("document.querySelector('iframe').contentDocument === null"), true);
  console.log("401 → 工作台登录 → 原页和锚点，沙箱隔离通过");
  const dir = second.replace(/\/?$/, "/");
  const dests = [first+"#team=sample", dir+"#part", new URL("docs/",dir).href, last+"#end"];
  for (const [i, url] of dests.entries()) {
    const path = new URL(url).pathname;
    await until(async () => visits.some(v => v.path === path && v.dest === "iframe" && v.auth && v.status === 200), "frame " + i);
    const doc = visits.find(v => v.path === path && v.dest === "document" && v.status === 200);
    assert(doc?.auth);
    if (i) assert.equal(doc.site, "same-origin");
    console.log("页面", i+1, doc.site, "已验证登录，外层和沙箱均 200");
    let id = "";
    await until(async () => {
      const { targetInfos } = await c.send("Target.getTargets");
      id = targetInfos.find((p: any) => p.type === "page" && p.url === url)?.targetId;
      return id;
    }, "target " + i);
    if (i === dests.length-1) break;
    await c.send("Target.activateTarget",{targetId:id});
    const {sessionId} = await c.send("Target.attachToTarget",{targetId:id});
    await Bun.sleep(300);
    for (const [n,type] of ["mousePressed","mouseReleased"].entries()) {
      const message = JSON.stringify({id:n+1, method:"Input.dispatchMouseEvent",params:{type,x:42,y:40,button:"left",clickCount:1}});
      await c.send("Target.sendMessageToTarget",{sessionId,message});
    }
  }
  assert.equal(visits.filter(v => v.status === 401).length, 1);
  assert.equal(visits.some(v => v.path.includes("/~")), false);
  assert.equal((await c.send("Target.getTargets")).targetInfos.filter((p: any) => p.type === "page").length, 4);
  console.log("新标签连续跳转、目录子页和无签名地址通过");

  // localhost → 127.0.0.1 是站外首跳。带锚点时，直接 replace 原 URL 可能只做页内定位。
  const external = Bun.serve({hostname: "127.0.0.1", port: 0, fetch: () => new Response(
    '<a style="display:block;height:120px" href="' + first + '#team=external">Next</a>',
    {headers: {"Content-Type": "text/html"}},
  )});
  try {
    await c.send("Page.bringToFront");
    await c.open("http://localhost:" + external.port, {waitMs: 150});
    visits.length = 0;
    for (const type of ["mousePressed", "mouseReleased"]) {
      await c.send("Input.dispatchMouseEvent", {type, x:42, y:40, button:"left", clickCount:1});
    }
    await until(async () => visits.some(v => v.dest === "iframe" && v.auth), "cross-site");
    assert.deepEqual(visits.filter(v => v.dest === "document").map(v => [v.site, v.auth, v.status]),
      [["cross-site", false, 401], ["same-origin", true, 200]]);
    assert.equal(await c.ev("document.querySelector('iframe').src.endsWith('#team=external')"), true);
    await c.send("Page.reload");
    await until(async () => visits.filter(v => v.dest === "iframe").length >= 2, "reload");
    assert([200, 304].includes(visits.at(-1)!.status));
    await c.send("Network.clearBrowserCookies");
    await c.send("Page.reload");
    await until(() => c.ev("!!document.querySelector('#share-login') && !document.querySelector('iframe')"), "logout");
    assert.equal(visits.at(-1)?.status, 401);
    console.log("站外带锚点自动恢复、刷新和退出后拒绝访问通过");
  } finally { external.stop(true); }

  // 旧分享弹出的标签即使是顶级页面仍受沙箱限制。直接访问登录页也不能出现死按钮。
  const login = base + "/auth/share#" + encodeURIComponent(new URL(first).pathname + "#team=sample");
  const legacy = Bun.serve({hostname:"127.0.0.1",port:0,fetch: () => new Response(
    [first, login].map(url => '<a href="' + url + '" target="_blank" rel="noopener">Open</a>').join("<br>"),
    { headers: { "Content-Type":"text/html", "Content-Security-Policy":"sandbox allow-scripts allow-popups allow-downloads allow-modals" } },
  )});
  try {
    await c.open("http://127.0.0.1:" + legacy.port, {waitMs:100});
    for (const [i,url] of [first,login].entries()) {
      await c.send("Page.bringToFront");
      await click(i ? "a:last-child" : "a:first-child");
      await until(async () => (await c.send("Target.getTargets")).targetInfos.some((t:any) =>
        t.type === "page" && t.url === url && t.title.includes("请在新标签页打开")), "restricted popup " + i);
    }
    assert.equal(loginPosts, 2);
    console.log("受限弹窗和登录页均提示在新标签页打开");
  } finally { legacy.stop(true); }
} finally {
  await c?.close();
  proxy.stop(true);
  daemon.kill();
  await daemon.exited;
  rmSync(root, {recursive:true,force:true});
}
