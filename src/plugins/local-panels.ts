// 面板是受信任的本地插件。仅 daemon 拥有实例，扫描清单、CLI 和 Runner 都不启动后台任务。
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileAtomic } from "../fs-durable.ts";
import { isStrictlyWithin } from "../path-within.ts";
import { cfg, log } from "../util.ts";
import type { PluginInstance } from "./loader.ts";

export interface LocalPanelContext {
  dataRoot: string;
  installation: string;
  active(): boolean;
  notify(text: string): void;
}

export interface LocalPanel {
  command(input: Record<string, unknown>, session: string): Promise<Response>;
  stop(reason: "shutdown" | "removed"): void;
}

type Start = (ctx: LocalPanelContext) => LocalPanel;
type Host = { root: string; dataRoot: string; notify: (text: string) => void };
type Running = { ctx: LocalPanelContext; panel: LocalPanel; dir: string };
const panels = new Map<string, Running>();
let host: Host | undefined;
export const localPanelRoute = /^\/api\/plugins\/([a-z0-9][a-z0-9-]{1,39})\/local-panel\/(.*)$/;

function retire(id: string, reason: "shutdown" | "removed") {
  const running = panels.get(id);
  if (!running) return;
  panels.delete(id);
  try { running.panel.stop(reason); }
  catch { log(`plugin [${id}] 本机面板清理失败`); }
}

export function startLocalPanelHost(opts: Host) {
  if (host) throw new Error("本机插件已启动");
  host = { ...opts, root: resolve(opts.root) };
  // CLI 或文件系统也可以停用/移除面板。定时检查之外，授权动作前还要同步复核。
  const timer = setInterval(() => {
    for (const [id, { ctx }] of panels) if (!ctx.active()) retire(id, "removed");
  }, 2000);
  timer.unref();
  return () => {
    clearInterval(timer);
    host = undefined;
    for (const id of panels.keys()) retire(id, "shutdown");
  };
}

// 即使 daemon 停着，或 CLI 在两次巡检之间快速停用、启用，也不能沿用停止前的授权。
export function revokePanel(root: string, id: string) {
  writeFileAtomic(join(root, `.panel-${id}.generation`), crypto.randomUUID(), { mode: 0o600 });
}

function installation(plugin: PluginInstance): string {
  const stat = lstatSync(plugin.dir);
  let generation = "";
  try { generation = readFileSync(join(dirname(plugin.dir), `.panel-${plugin.manifest.id}.generation`), "utf8"); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  const stamp = [generation, stat.dev, stat.ino, stat.birthtimeMs, plugin.realDir, plugin.manifest.version];
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(stamp)).digest("hex");
}

function current(plugin: PluginInstance, root: string, key: string) {
  try {
    if (cfg.prerelease?.enabled || installation(plugin) !== key || realpathSync(plugin.dir) !== plugin.realDir) return false;
    const info = JSON.parse(readFileSync(plugin.manifest.localPanel!.file, "utf8"));
    if (info.version !== plugin.manifest.version || info.localPanel?.id !== plugin.manifest.id) return false;
    let state;
    try { state = JSON.parse(readFileSync(join(root, ".plugins-state.json"), "utf8")); }
    catch (err) { if (err.code !== "ENOENT") return false; }
    return (state?.[plugin.manifest.id] ?? info.enabled ?? true) === true;
  } catch { return false; }
}

export function panelEntry(dir: string) {
  for (const file of ["index.html", "panel.css", "panel.js", "index.js"]) {
    const asset = join(dir, file);
    if (!lstatSync(asset).isFile()) throw new Error("面板资源不可用");
  }
  return join(dir, "index.js");
}

async function mount(plugin: PluginInstance, owner: Host) {
  const { id } = plugin.manifest;
  const key = installation(plugin);
  const old = panels.get(id);
  if (old?.ctx.installation === key && old.ctx.active()) return;
  retire(id, "removed");
  const path = panelEntry(plugin.realDir);
  const { startLocalPanel } = await import(`${pathToFileURL(path).href}?v=${encodeURIComponent(plugin.manifest.version)}`) as { startLocalPanel: Start };
  if (owner !== host || !current(plugin, owner.root, key)) throw new Error("本机插件已变更");
  const ctx: LocalPanelContext = {
    dataRoot: owner.dataRoot, installation: key, notify: owner.notify,
    active: () => panels.get(id)?.ctx === ctx && current(plugin, owner.root, key),
  };
  const panel = startLocalPanel(ctx);
  panels.set(id, { panel, ctx, dir: plugin.realDir });
}

export async function reconcileLocalPanels(root: string, list: Map<string, PluginInstance>) {
  const owner = host;
  if (!owner || owner.root !== root) return;
  for (const id of panels.keys()) {
    const next = list.get(id);
    if (!next?.manifest.localPanel || next.state !== "ready") retire(id, "removed");
  }
  for (const plugin of list.values()) {
    if (!plugin.manifest.localPanel || plugin.state !== "ready") continue;
    try { await mount(plugin, owner); }
    catch {
      retire(plugin.manifest.id, "removed");
      plugin.state = "error";
      plugin.error = "无法启动本机插件，请检查安装包和本机数据权限";
    }
  }
}

const types = new Map([["", "text/html"], ["panel.js", "text/javascript"], ["panel.css", "text/css"]]);
const failure = (status: number, error: string) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

async function input(req: Request) {
  if (!req.body || req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
  const reader = req.body.getReader();
  const bytes = new Uint8Array(32768);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) { await reader.cancel(); return null; }
      bytes.set(value, size);
      size += value.length;
    }
    const data = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
  finally { reader.releaseLock(); }
}

// 调用方先验证本机、页面会话和同源请求。插件仅得到会话摘要，不接触 Cookie 或请求头。
export async function routeLocalPanel(req: Request, id: string, resource: string, session: string, onCommand?: () => void) {
  const item = panels.get(id);
  if (!item?.ctx.active()) return failure(404, "本机插件未启用");
  try {
    if (resource === "action" && req.method === "POST") {
      const body = await input(req);
      if (!body) return failure(400, "请求格式或长度不正确");
      if (!item.ctx.active()) return failure(404, "本机插件已停用");
      onCommand?.();
      const response = await item.panel.command(body, session);
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
    const mime = types.get(resource);
    if (req.method !== "GET" || !mime) return failure(404, "没有该资源");
    const path = realpathSync(join(item.dir, resource || "index.html"));
    if (!isStrictlyWithin(item.dir, path)) return failure(404, "没有该资源");
    return new Response(Bun.file(path), { headers: {
      "Content-Type": mime + "; charset=utf-8", "Cache-Control": "no-store",
      "X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'",
    } });
  } catch { return failure(500, "本机插件操作失败，请检查安装包与权限"); }
}
