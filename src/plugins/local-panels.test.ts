import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg } from "../util.ts";
import { linkPlugin, loadPlugins, resetPluginsForTest, routePlugins, togglePlugin, unlinkPlugin } from "./loader.ts";
import { routeLocalPanel, startLocalPanelHost } from "./local-panels.ts";

// dev 检出会保留上次预发布配置。显式模拟正式环境，只有预发布场景才禁止挂载。
let savedPrerelease: typeof cfg.prerelease;
beforeEach(() => {
  savedPrerelease = cfg.prerelease;
  cfg.prerelease = { ...savedPrerelease, enabled: false };
});
afterEach(() => { cfg.prerelease = savedPrerelease; });

function setup() {
  const dataRoot = mkdtempSync(join(tmpdir(), "local-panels-"));
  const dir = join(dataRoot, "demo-panel"), root = join(dataRoot, "plugins");
  const events: string[] = [];
  mkdirSync(dir);
  const id = "demo-panel";
  const metadata = { name: "演示", version: "1", localPanel: { id, title: "示例面板" } };
  const manifest = join(dir, "ownward.plugin.json");
  writeFileSync(manifest, JSON.stringify(metadata));
  for (const file of ["index.html", "panel.js", "panel.css"]) writeFileSync(join(dir, file), file);
  writeFileSync(join(dir, "index.js"), `
    export function startLocalPanel(ctx) {
      ctx.notify("start");
      return {
        stop(reason) { ctx.notify(reason); },
        command: async (body, session) => Response.json({ body, session, installation: ctx.installation })
      };
    }
  `);
  const start = () => startLocalPanelHost({ root, dataRoot, notify: text => { events.push(text); } });
  const call = async (path = "", local = true, body?: object) => {
    const url = new URL("http://localhost/api/plugins" + path);
    const req = new Request(url.href, body ? { method: "POST", body: JSON.stringify(body) } : undefined);
    const response = await routePlugins(req, url, { root, dataRoot, local });
    return { status: response?.status, data: await response?.json() as any };
  };
  const command = (body: unknown = {}) => routeLocalPanel(new Request("http://localhost/", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }), id, "action", "current");
  const dispose = () => { resetPluginsForTest(); rmSync(dataRoot, { recursive: true, force: true }); };
  return { dir, id, root, events, start, call, command, dispose, metadata, manifest };
}

test("未装无入口；只有 daemon 启动，重载不重复启动，停用和移除即时关停", async () => {
  const f = setup();
  let stop: (() => void) | undefined;
  try {
    expect((await f.call()).data.plugins).toEqual([]);
    expect((await f.command()).status).toBe(404);
    await linkPlugin(f.dir, { root: f.root });
    expect((await f.command()).status).toBe(404);
    stop = f.start();
    await Promise.all([f.call("?refresh=1"), f.call("?refresh=1")]);
    expect(f.events).toEqual(["start"]);
    const result = await f.command({ action: "show" });
    expect(await result.json()).toMatchObject({ body: { action: "show" }, session: "current" });
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect((await f.command([])).status).toBe(400);
    expect((await f.command({ text: "x".repeat(32768) })).status).toBe(400);
    const page = await routeLocalPanel(new Request("http://localhost/"), f.id, "", "current");
    expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(await page.text()).toBe("index.html");
    expect((await routeLocalPanel(new Request("http://localhost/"), f.id, "index.js", "current")).status).toBe(404);
    await togglePlugin(f.id, false, { root: f.root });
    expect((await f.command()).status).toBe(404);
    expect((await f.call("/views")).data.views.some(v => v.pluginId === f.id)).toBe(false);
    await togglePlugin(f.id, true, { root: f.root });
    await unlinkPlugin(f.id, { root: f.root });
    expect(f.events).toEqual(["start", "removed", "start", "removed"]);
    expect((await f.command()).status).toBe(404);
  } finally { stop?.(); f.dispose(); }
});

test("本地列表和侧栏随安装状态变化；远程看不到、不能接入/管理；面板不允许编辑或仅隐藏", async () => {
  const f = setup(), stop = f.start();
  try {
    const link = { targetDir: f.dir };
    expect((await f.call("/link", false, link)).status).toBe(403);
    const response = await f.call("/link", true, link);
    expect(response.data.plugins[0]).toMatchObject({ panelTitle: "示例面板", state: "ready" });
    const id = f.id;
    const view = (await f.call("/views/pin", true, { id, pinned: true })).data;
    expect(view.pinned.some(v => v.id === id)).toBe(true);
    expect(view.views.find(v => v.id === id)).toMatchObject({ localOnly: true, iframeUrl: "/api/plugins/demo-panel/local-panel/" });
    expect((await f.call("/views", true, { id, name: "换名" })).status).toBe(400);
    expect((await f.call("/views/toggle", true, { id, enabled: false })).status).toBe(400);
    expect((await f.call("", false)).data.plugins).toEqual([]);
    expect((await f.call("/views", false)).data.pinned.some(v => v.id === id)).toBe(false);
    expect((await f.call("/demo-panel/toggle", false, { enabled: false })).status).toBe(403);
    expect((await f.call("/unlink", false, { id })).status).toBe(403);
  } finally { stop(); f.dispose(); }
});

test("预发布不挂载，正常重启保留身份，离线停用再启用必须取得新授权", async () => {
  const f = setup();
  let stop = f.start();
  const get = async () => (await (await f.command()).json() as any).installation;
  try {
    cfg.prerelease.enabled = true;
    await linkPlugin(f.dir, { root: f.root });
    expect(f.events).toEqual([]);
    expect((await f.call()).data.plugins).toEqual([]);
    cfg.prerelease.enabled = false;
    await loadPlugins({ root: f.root, force: true });
    const before = await get();
    expect(before).toBeTruthy();
    stop();
    stop = f.start();
    await loadPlugins({ root: f.root, force: true });
    expect(await get()).toBe(before);
    stop();
    await togglePlugin(f.id, false, { root: f.root });
    await togglePlugin(f.id, true, { root: f.root });
    stop = f.start();
    await loadPlugins({ root: f.root, force: true });
    const next = await get();
    expect(next).toBeTruthy();
    expect(next).not.toBe(before);
    writeFileSync(f.manifest, JSON.stringify({ ...f.metadata, version: "2" }));
    expect((await f.command()).status).toBe(404);
    await loadPlugins({ root: f.root, force: true });
    expect(await get()).not.toBe(next);
  } finally { stop(); f.dispose(); }
});
