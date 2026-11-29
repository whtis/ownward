// V4 极简文件约定插件系统（Phase 5：替代 V3 5,000+ 行重型 IPC Extension/Vertical 宿主）：
// 扫描 ~/.ownward/plugins/<id>/plugin.json，按需加载同目录 index.ts / index.js 与 SKILL.md，
// 支持挂载 HTTP 路由（/api/plugins/<id>/*）、MCP 工具、飞书指令前缀扩展、角色 Skill 注入与定时钩子，
// 零注册中心、零独立守护进程。
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { registerAgentTool, type AgentToolDef } from "../agent-tool-registry.ts";
import { buildNoticeCard, sendCardToChat, sendMarkdownToChat, sendTextToChat } from "../lark-cards.ts";
import { computeNextRunAtMs, validateSchedule } from "../shift/schedule.ts";
import { loadShifts, saveShifts } from "../shift/store.ts";
import type { ShiftDelivery, ShiftJob, ShiftSchedule, ShiftSessionTarget } from "../shift/types.ts";
import { wrapRoleSkill } from "../skills/role-envelope.ts";
import { cfg, DATA, log, taskLink } from "../util.ts";

export interface PluginShiftHook {
  id?: string;
  name: string;
  schedule: ShiftSchedule;
  prompt: string;
  roleId?: string;
  dir?: string;
  engine?: "agy" | "claude" | "codex";
  model?: string;
  effort?: string;
  sessionTarget?: ShiftSessionTarget;
  delivery?: ShiftDelivery;
  enabled?: boolean;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  entry?: string;
  enabled?: boolean;
  larkPrefixes?: string[];
  roles?: string[];
  allowedCommands?: string[];
  shifts?: PluginShiftHook[];
  webUrl?: string;
}

export interface PluginRoleSummary {
  id: string;
  name: string;
  scope: string;
  description: string;
  primaryProject: string;
  dirs: string[];
}

export interface PluginRuntime {
  pluginId: string;
  pluginDir: string;
  manifest: PluginManifest;
  listRoles: () => Promise<PluginRoleSummary[]>;
  dispatchReadOnly: (input: { roleId: string; dir?: string; prompt: string }) => Promise<{ taskId: string; taskUrl: string; roleName: string }>;
  recordRoleCandidate: (input: { roleId: string; text: string; evidence?: string; sourceChatId?: string }) => Promise<{ ok: boolean; candidateId?: string; message?: string }>;
  buildTaskCard: (input: { text: string; context?: string[]; taskId: string; buttonText?: string }) => object;
}

export interface PluginLarkContext {
  senderId: string;
  chatId: string;
  messageId: string;
  pluginDir: string;
  manifest: PluginManifest;
  runtime: PluginRuntime;
}

export interface PluginLarkResult {
  handled: boolean;
  reply?: string;
  markdown?: string;
  card?: object;
}

export interface PluginInstance {
  manifest: PluginManifest;
  dir: string;
  displayDir: string;
  state: "ready" | "disabled" | "error";
  error?: string;
  skillMarkdown?: string;
  handleHttp?: (req: Request, subPath: string, url: URL) => Response | Promise<Response>;
  handleLarkText?: (text: string, meta: PluginLarkContext) => Promise<PluginLarkResult>;
  toolNames: string[];
}

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const MESSAGE_ID_RE = /^om_[\w-]+$/;

function shortHome(p: string, home = homedir()): string {
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

export function defaultPluginsRoot(home = homedir()): string {
  return process.env.OWNWARD_PLUGINS_ROOT?.trim() || join(home, ".ownward", "plugins");
}

function strList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
  return out.length ? [...new Set(out)] : undefined;
}

function parseShiftHooks(raw: unknown): PluginShiftHook[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PluginShiftHook[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const prompt = typeof r.prompt === "string" ? r.prompt.trim() : "";
    if (!name || !prompt || !r.schedule || typeof r.schedule !== "object") continue;
    try {
      const schedule = validateSchedule(r.schedule as ShiftSchedule);
      out.push({
        ...(typeof r.id === "string" && r.id.trim() ? { id: r.id.trim().replace(/[^a-zA-Z0-9_-]/g, "-") } : {}),
        name,
        schedule,
        prompt,
        ...(typeof r.roleId === "string" && r.roleId.trim() ? { roleId: r.roleId.trim() } : {}),
        ...(typeof r.dir === "string" && r.dir.trim() ? { dir: r.dir.trim() } : {}),
        ...(r.engine === "agy" || r.engine === "claude" || r.engine === "codex" ? { engine: r.engine } : {}),
        ...(typeof r.model === "string" && r.model.trim() ? { model: r.model.trim() } : {}),
        ...(typeof r.effort === "string" && r.effort.trim() ? { effort: r.effort.trim() } : {}),
        ...(r.sessionTarget === "persistent" || r.sessionTarget === "isolated" ? { sessionTarget: r.sessionTarget } : {}),
        ...(r.delivery === "silent" || r.delivery === "announce" || r.delivery === "main" ? { delivery: r.delivery } : {}),
        ...(typeof r.enabled === "boolean" ? { enabled: r.enabled } : {}),
      });
    } catch { /* 跳过非法钩子，不阻断整个插件加载 */ }
  }
  return out.length ? out : undefined;
}

function parsePluginManifest(entryName: string, raw: any): PluginManifest {
  if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || !raw.name.trim()) {
    throw new Error("缺少 name 字段");
  }
  const larkPrefixes = Array.isArray(raw.larkPrefixes)
    ? raw.larkPrefixes.filter((x: unknown): x is string => typeof x === "string" && !!x.trim())
    : undefined;
  const roles = strList(raw.roles);
  const allowedCommands = strList(raw.allowedCommands);
  const shifts = parseShiftHooks(raw.shifts);
  const webUrl = typeof raw.webUrl === "string" && /^https?:\/\//i.test(raw.webUrl.trim()) ? raw.webUrl.trim() : undefined;
  return {
    id: entryName,
    name: raw.name.trim(),
    version: typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.1.0",
    ...(typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.trim() } : {}),
    entry: typeof raw.entry === "string" && raw.entry.trim() ? raw.entry.trim() : "index.ts",
    enabled: raw.enabled !== false,
    ...(larkPrefixes?.length ? { larkPrefixes } : {}),
    ...(roles ? { roles } : {}),
    ...(allowedCommands ? { allowedCommands } : {}),
    ...(shifts ? { shifts } : {}),
    ...(webUrl ? { webUrl } : {}),
  };
}

function readSkillMarkdown(dir: string): string | undefined {
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(skillFile)) return undefined;
  try {
    const content = readFileSync(skillFile, "utf8").trim();
    return content ? content.slice(0, 12_000) : undefined;
  } catch {
    return undefined;
  }
}

function createPluginRuntime(manifest: PluginManifest, pluginDir: string): PluginRuntime {
  return {
    pluginId: manifest.id,
    pluginDir,
    manifest,
    listRoles: async () => {
      const { listRoles } = await import("../roles.ts");
      return listRoles().filter((r) => r.status === "active" && !r.conflict).map((r) => ({
        id: r.id,
        name: r.name,
        scope: r.scope,
        description: r.description,
        primaryProject: r.primaryProject,
        dirs: r.dirs,
      }));
    },
    dispatchReadOnly: async ({ roleId, dir, prompt }) => {
      const [{ resolveRole }, { dispatchTask }] = await Promise.all([
        import("../roles.ts"),
        import("../dispatch.ts"),
      ]);
      const resolved = resolveRole(roleId);
      if ("msg" in resolved) throw new Error(resolved.msg);
      const role = resolved.role;
      const targetDir = dir || role.dirs[0];
      const task = await dispatchTask({
        ...(targetDir ? { dir: targetDir } : {}),
        role: role.id,
        prompt,
        permission: "safe",
        isolateNonGit: true,
        modelInput: false,
        ordinary: true,
      });
      return { taskId: task.id, taskUrl: taskLink(task.id), roleName: role.name };
    },
    recordRoleCandidate: async ({ roleId, text, evidence, sourceChatId }) => {
      const { createRoleCandidate } = await import("../roles.ts");
      const res = createRoleCandidate(roleId, { text, evidence, sourceChatId });
      if ("msg" in res) return { ok: false, message: res.msg };
      return { ok: true, candidateId: res.candidate.id };
    },
    buildTaskCard: ({ text, context = [], taskId, buttonText = "打开排查会话" }) => buildNoticeCard({
      source: manifest.id,
      text,
      context,
      actions: [{ text: buttonText, url: taskLink(taskId), primary: true }],
    }),
  };
}

let runtimeOverridesForTest: Partial<PluginRuntime> | null = null;
export function setPluginRuntimeForTest(overrides: Partial<PluginRuntime> | null): void {
  runtimeOverridesForTest = overrides;
}
function runtimeFor(manifest: PluginManifest, dir: string): PluginRuntime {
  const base = createPluginRuntime(manifest, dir);
  return runtimeOverridesForTest ? { ...base, ...runtimeOverridesForTest } : base;
}

let loadedPlugins: Map<string, PluginInstance> | null = null;
let loadedRoot = "";

export function resetPluginsForTest(): void {
  loadedPlugins = null;
  loadedRoot = "";
  runtimeOverridesForTest = null;
  answeredPluginMessages.clear();
}

export async function loadPlugins(opts: { root?: string; force?: boolean } = {}): Promise<PluginInstance[]> {
  const root = resolve(opts.root ?? defaultPluginsRoot());
  if (!opts.force && loadedPlugins && loadedRoot === root) {
    return [...loadedPlugins.values()];
  }
  const map = new Map<string, PluginInstance>();
  if (!existsSync(root)) {
    loadedPlugins = map;
    loadedRoot = root;
    return [];
  }

  for (const entryName of readdirSync(root).sort()) {
    if (!PLUGIN_ID_RE.test(entryName)) continue;
    const dir = join(root, entryName);
    const displayDir = shortHome(dir);
    const manifestFile = join(dir, "plugin.json");
    if (!existsSync(manifestFile)) continue;

    let manifest: PluginManifest;
    try {
      const raw = JSON.parse(readFileSync(manifestFile, "utf8"));
      manifest = parsePluginManifest(entryName, raw);
    } catch (e) {
      map.set(entryName, {
        manifest: { id: entryName, name: entryName, version: "0.0.0", enabled: false },
        dir,
        displayDir,
        state: "error",
        error: `plugin.json 解析失败：${e instanceof Error ? e.message : String(e)}`,
        toolNames: [],
      });
      continue;
    }

    const skillMarkdown = readSkillMarkdown(dir);

    if (manifest.enabled === false) {
      map.set(entryName, { manifest, dir, displayDir, state: "disabled", ...(skillMarkdown ? { skillMarkdown } : {}), toolNames: [] });
      continue;
    }

    const entryPath = resolve(dir, manifest.entry || "index.ts");
    if (!entryPath.startsWith(dir + "/")) {
      map.set(entryName, { manifest, dir, displayDir, state: "error", error: "entry 路径越界", ...(skillMarkdown ? { skillMarkdown } : {}), toolNames: [] });
      continue;
    }

    if (!existsSync(entryPath)) {
      map.set(entryName, { manifest, dir, displayDir, state: "ready", ...(skillMarkdown ? { skillMarkdown } : {}), toolNames: [] });
      continue;
    }

    try {
      const mod = await import(`${pathToFileURL(entryPath).href}?v=${encodeURIComponent(manifest.version)}`);
      const rawObj = (mod.default && typeof mod.default === "object" ? mod.default : mod) as Record<string, any>;
      const rt = runtimeFor(manifest, dir);
      const pluginObj = typeof rawObj.setup === "function" ? (await rawObj.setup(rt)) || rawObj : rawObj;
      const toolNames: string[] = [];
      if (Array.isArray(pluginObj.tools)) {
        for (const tool of pluginObj.tools as AgentToolDef[]) {
          if (tool && typeof tool.name === "string" && typeof tool.handler === "function") {
            registerAgentTool(tool);
            toolNames.push(tool.name);
          }
        }
      }
      map.set(entryName, {
        manifest,
        dir,
        displayDir,
        state: "ready",
        ...(skillMarkdown ? { skillMarkdown } : {}),
        toolNames,
        ...(typeof pluginObj.handleHttp === "function" ? { handleHttp: pluginObj.handleHttp } : {}),
        ...(typeof pluginObj.handleLarkText === "function" ? { handleLarkText: pluginObj.handleLarkText } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`plugin [${entryName}] load error: ${msg}`);
      map.set(entryName, { manifest, dir, displayDir, state: "error", error: msg, ...(skillMarkdown ? { skillMarkdown } : {}), toolNames: [] });
    }
  }

  loadedPlugins = map;
  loadedRoot = root;
  return [...map.values()];
}

/** 同步提取绑定给指定角色的插件 SKILL.md 与只读命令白名单，包装为 <ownward-role-skill> 信封（展示层自动剥离）。 */
export function pluginSkillContextForRole(roleId: string, opts: { root?: string } = {}): string {
  if (!roleId) return "";
  const root = resolve(opts.root ?? defaultPluginsRoot());
  const manifestsAndSkills: { manifest: PluginManifest; skillMarkdown?: string }[] = [];

  if (loadedPlugins && loadedRoot === root) {
    for (const p of loadedPlugins.values()) {
      if (p.state === "ready") manifestsAndSkills.push({ manifest: p.manifest, skillMarkdown: p.skillMarkdown });
    }
  } else if (existsSync(root)) {
    try {
      for (const entryName of readdirSync(root).sort()) {
        if (!PLUGIN_ID_RE.test(entryName)) continue;
        const dir = join(root, entryName);
        const manifestFile = join(dir, "plugin.json");
        if (!existsSync(manifestFile)) continue;
        try {
          const manifest = parsePluginManifest(entryName, JSON.parse(readFileSync(manifestFile, "utf8")));
          if (manifest.enabled === false) continue;
          manifestsAndSkills.push({ manifest, skillMarkdown: readSkillMarkdown(dir) });
        } catch { /* skip broken */ }
      }
    } catch { /* ignore */ }
  }

  const blocks: string[] = [];
  for (const { manifest, skillMarkdown } of manifestsAndSkills) {
    const roles = manifest.roles ?? [];
    if (!roles.includes("*") && !roles.includes(roleId)) continue;
    const parts: string[] = [];
    if (skillMarkdown) parts.push(skillMarkdown);
    if (manifest.allowedCommands?.length) {
      parts.push(`> 插件声明的只读诊断命令白名单：\`${manifest.allowedCommands.join("`, `")}\`（严禁执行写入、删除或外发操作）。`);
    }
    if (!parts.length) continue;
    const safeVersion = `plugin_${manifest.id}_${manifest.version}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    blocks.push(wrapRoleSkill({
      versionId: safeVersion || "plugin_v1",
      name: manifest.id,
      markdown: parts.join("\n\n"),
    }));
  }
  return blocks.join("");
}

/** 将已启用插件声明的 shifts 定时钩子幂等登记到 shifts.json（仅首次缺失时补齐，绝不覆盖用户后续启停或修改）。 */
export async function syncPluginShifts(opts: { root?: string; shiftRoot?: string; plugins?: PluginInstance[]; nowMs?: number } = {}): Promise<number> {
  const list = opts.plugins ?? await loadPlugins({ root: opts.root });
  const shiftRoot = opts.shiftRoot ?? DATA;
  const existing = loadShifts(shiftRoot);
  const existingIds = new Set(existing.map((j) => j.id));
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let added = 0;

  for (const p of list) {
    if (p.state !== "ready" || !p.manifest.shifts?.length) continue;
    for (let i = 0; i < p.manifest.shifts.length; i++) {
      const hook = p.manifest.shifts[i]!;
      const suffix = hook.id || String(i + 1);
      const id = `shf-plg-${p.manifest.id}-${suffix}`.slice(0, 64);
      if (existingIds.has(id)) continue;
      const enabled = hook.enabled === true;
      const job: ShiftJob = {
        id,
        name: hook.name.slice(0, 80),
        enabled,
        ...(hook.schedule.kind === "at" ? { deleteAfterRun: true } : {}),
        schedule: hook.schedule,
        prompt: hook.prompt.slice(0, 16_000),
        ...(hook.roleId ? { roleId: hook.roleId } : {}),
        ...(hook.dir ? { dir: hook.dir } : {}),
        ...(hook.engine ? { engine: hook.engine } : {}),
        ...(hook.model ? { model: hook.model } : {}),
        ...(hook.effort ? { effort: hook.effort } : {}),
        sessionTarget: hook.sessionTarget ?? "isolated",
        delivery: hook.delivery ?? "announce",
        state: {
          nextRunAtMs: enabled ? computeNextRunAtMs(hook.schedule, nowMs) : null,
          consecutiveErrors: 0,
        },
        recentRuns: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      existing.push(job);
      existingIds.add(id);
      added++;
    }
  }
  if (added > 0) {
    saveShifts(existing, shiftRoot);
    log(`plugins: 同步了 ${added} 条插件定时钩子至 shifts.json`);
  }
  return added;
}

function larkSenderId(p: any): string {
  return String(p?.sender_open_id || (typeof p?.sender_id === "string" ? p.sender_id : p?.sender?.sender_id?.open_id) || "");
}

function extractLarkText(p: any): string | null {
  const type = String(p?.message_type || "text");
  const raw = typeof p?.content === "string" ? p.content : "";
  if (type === "text") {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j.text === "string") return j.text.trim();
    } catch {}
    return raw.trim();
  }
  if (type === "post") {
    try {
      let obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj.content)) {
        const inner = Object.values(obj).find((v: any) => v && typeof v === "object" && Array.isArray(v.content));
        if (inner) obj = inner;
      }
      if (obj && Array.isArray(obj.content)) {
        const para = (line: unknown) => (Array.isArray(line) ? line : []).map((el: any) => {
          if (!el || typeof el !== "object") return "";
          if (el.tag === "img") return "[图片]";
          if (el.tag === "at") return `@${el.user_name || ""}`;
          return typeof el.text === "string" ? el.text : "";
        }).join("");
        return [typeof obj.title === "string" ? obj.title : "", ...obj.content.map(para)].map((s) => s.trim()).filter(Boolean).join("\n").trim();
      }
    } catch {}
    return raw.trim();
  }
  return null;
}

/** 同步判断一条飞书入站事件是否由已启用插件的前缀规则接管（供 triage 去重跳过，即使未开启 assistant.lark.enabled 也生效）。 */
export function isPluginLarkMessage(p: any, opts: { root?: string } = {}): boolean {
  if (p?.chat_type !== "p2p") return false;
  const owner = String(cfg.notify?.larkUserId || "");
  if (!owner || larkSenderId(p) !== owner) return false;
  const msgId = String(p?.message_id || p?.id || "");
  if (!MESSAGE_ID_RE.test(msgId)) return false;
  const said = extractLarkText(p);
  if (!said) return false;

  const root = resolve(opts.root ?? defaultPluginsRoot());
  if (loadedPlugins && loadedRoot === root) {
    for (const plg of loadedPlugins.values()) {
      if (plg.state !== "ready" || !plg.manifest.larkPrefixes?.length) continue;
      if (plg.manifest.larkPrefixes.some((pfx) => said.startsWith(pfx) || said.startsWith(pfx.trim()))) return true;
    }
    return false;
  }
  if (!existsSync(root)) return false;
  try {
    for (const entryName of readdirSync(root)) {
      if (!PLUGIN_ID_RE.test(entryName)) continue;
      const mf = join(root, entryName, "plugin.json");
      if (!existsSync(mf)) continue;
      try {
        const m = parsePluginManifest(entryName, JSON.parse(readFileSync(mf, "utf8")));
        if (m.enabled === false || !m.larkPrefixes?.length) continue;
        if (m.larkPrefixes.some((pfx) => said.startsWith(pfx) || said.startsWith(pfx.trim()))) return true;
      } catch {}
    }
  } catch {}
  return false;
}

const answeredPluginMessages = new Set<string>();

export async function handlePluginLarkIntake(
  p: any,
  opts: {
    root?: string;
    sendText?: (chatId: string, text: string, replyTo?: string) => Promise<{ ok: boolean; error?: string }> | void;
    sendMarkdown?: (chatId: string, md: string, replyTo?: string) => Promise<{ ok: boolean; error?: string }> | void;
    sendCard?: (chatId: string, card: object, replyTo?: string) => Promise<{ ok: boolean; error?: string }> | void;
  } = {},
): Promise<boolean> {
  if (p?.chat_type !== "p2p") return false;
  const owner = String(cfg.notify?.larkUserId || "");
  const senderId = larkSenderId(p);
  if (!owner || senderId !== owner) return false;
  const messageId = String(p?.message_id || p?.id || "");
  const chatId = String(p?.chat_id || "");
  if (!MESSAGE_ID_RE.test(messageId) || !chatId) return false;
  const said = extractLarkText(p);
  if (!said) return false;

  const list = await loadPlugins({ root: opts.root });
  for (const pObj of list) {
    if (pObj.state !== "ready" || !pObj.handleLarkText) continue;
    if (pObj.manifest.larkPrefixes?.length) {
      const matched = pObj.manifest.larkPrefixes.some((pfx) => said.startsWith(pfx) || said.startsWith(pfx.trim()));
      if (!matched) continue;
    }
    try {
      const res = await pObj.handleLarkText(said, {
        senderId,
        chatId,
        messageId,
        pluginDir: pObj.dir,
        manifest: pObj.manifest,
        runtime: runtimeFor(pObj.manifest, pObj.dir),
      });
      if (!res?.handled) continue;
      if (!answeredPluginMessages.has(messageId)) {
        answeredPluginMessages.add(messageId);
        if (answeredPluginMessages.size > 500) answeredPluginMessages.delete(answeredPluginMessages.values().next().value!);
        const tx = opts.sendText ?? sendTextToChat;
        const md = opts.sendMarkdown ?? sendMarkdownToChat;
        const cd = opts.sendCard ?? sendCardToChat;
        if (res.card) {
          void Promise.resolve(cd(chatId, res.card, messageId)).catch((e) => log(`plugin [${pObj.manifest.id}] sendCard error: ${e}`));
        } else if (res.markdown) {
          void Promise.resolve(md(chatId, res.markdown, messageId)).catch((e) => log(`plugin [${pObj.manifest.id}] sendMarkdown error: ${e}`));
        } else if (res.reply) {
          void Promise.resolve(tx(chatId, res.reply, messageId)).catch((e) => log(`plugin [${pObj.manifest.id}] sendText error: ${e}`));
        }
      }
      return true;
    } catch (e) {
      log(`plugin [${pObj.manifest.id}] lark hook error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return false;
}

export async function togglePlugin(id: string, enabled: boolean, opts: { root?: string } = {}): Promise<PluginInstance[]> {
  if (!PLUGIN_ID_RE.test(id)) throw new Error(`插件 ID 不合法：${id}`);
  const root = resolve(opts.root ?? defaultPluginsRoot());
  const manifestFile = join(root, id, "plugin.json");
  if (!existsSync(manifestFile)) throw new Error(`未找到插件：${id}`);
  const raw = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (!raw || typeof raw !== "object") throw new Error("plugin.json 内容损坏");
  raw.enabled = Boolean(enabled);
  const tmp = `${manifestFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
  renameSync(tmp, manifestFile);
  return await loadPlugins({ root, force: true });
}

function serializePluginList(list: PluginInstance[], root: string) {
  return {
    ok: true,
    pluginsRoot: shortHome(resolve(root)),
    plugins: list.map((x) => ({
      id: x.manifest.id,
      name: x.manifest.name,
      version: x.manifest.version,
      description: x.manifest.description || "",
      displayDir: x.displayDir,
      enabled: x.manifest.enabled !== false,
      state: x.state,
      error: x.error,
      tools: x.toolNames,
      larkPrefixes: x.manifest.larkPrefixes ?? [],
      roles: x.manifest.roles ?? [],
      allowedCommands: x.manifest.allowedCommands ?? [],
      hasSkill: Boolean(x.skillMarkdown),
      shiftsCount: x.manifest.shifts?.length ?? 0,
      ...(x.manifest.webUrl ? { webUrl: x.manifest.webUrl } : {}),
    })),
  };
}

export async function routePlugins(req: Request, url: URL, opts: { root?: string } = {}): Promise<Response | null> {
  const p = url.pathname;
  const root = opts.root ?? defaultPluginsRoot();
  if (req.method === "GET" && p === "/api/plugins") {
    const list = await loadPlugins({ root, force: url.searchParams.get("refresh") === "1" });
    return new Response(JSON.stringify(serializePluginList(list, root)), { headers: { "Content-Type": "application/json" } });
  }

  const toggleMatch = /^\/api\/plugins\/([a-z0-9][a-z0-9-]{1,39})\/toggle$/.exec(p);
  if (req.method === "POST" && toggleMatch) {
    try {
      const body = await req.json().catch(() => ({})) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") {
        return new Response(JSON.stringify({ ok: false, message: "缺少布尔字段 enabled" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const list = await togglePlugin(toggleMatch[1]!, body.enabled, { root });
      return new Response(JSON.stringify(serializePluginList(list, root)), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, message: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  const m = /^\/api\/plugins\/([a-z0-9][a-z0-9-]{1,39})(\/.*)?$/.exec(p);
  if (!m) return null;
  const list = await loadPlugins({ root });
  const target = list.find((x) => x.manifest.id === m[1]);
  if (!target || target.state !== "ready" || !target.handleHttp) {
    return new Response(JSON.stringify({ ok: false, msg: `插件 ${m[1]} 未启用或未提供 HTTP 路由` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  return await target.handleHttp(req, m[2] || "/", url);
}
