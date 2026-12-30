// V4 标准插件与外部应用连接器运行时：
// 1. 多规范兼容扫描 `~/.ownward/plugins/<id>/`：同时识别 `ownward.plugin.json`、`plugin.json`、
//    Claude Code `.claude-plugin/plugin.json`、Codex `.codex-plugin/plugin.json` 与标准 `.mcp.json` / `mcp_config.json`；
// 2. 启停状态外置到 `<pluginsRoot>/.plugins-state.json`，绝不原地污染软链进来的 Git 仓库；
// 3. 支持挂载 HTTP 路由（`/api/plugins/<id>/*`）、MCP 工具（JS/TS 模块或标准 `.mcp.json` Stdio/HTTP）、
//    飞书指令前缀扩展、角色 `SKILL.md` / `skills/*/SKILL.md` 注入、`shifts` 定时排班与轻量无状态 `monitors` 告警流；
// 4. 承载远程 MCP OAuth 2.1（DCR + PKCE）连接路由（`/api/plugins/apps`、`/api/plugins/oauth/*`）。

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { basename, join, resolve } from "path";
import { pathToFileURL } from "url";
import { panelEntry, reconcileLocalPanels, revokePanel } from "./local-panels.ts";
import { isStrictlyWithin } from "../path-within.ts";
import { AGENT_SESSION_KINDS, registerAgentTool, type AgentSessionKind, type AgentToolDef } from "../agent-tool-registry.ts";
import { BRAND_FAVICON_LINK_TAG } from "../brand-icon.ts";
import { buildNoticeCard, sendCardToChat, sendMarkdownToChat, sendTextToChat } from "../lark-cards.ts";
import { notify, type NotifyLevel } from "../notify.ts";
import { computeNextRunAtMs, validateSchedule } from "../shift/schedule.ts";
import { mutateShifts } from "../shift/store.ts";
import type { ShiftDelivery, ShiftJob, ShiftSchedule, ShiftSessionTarget } from "../shift/types.ts";
import { wrapRoleSkill } from "../skills/role-envelope.ts";
import { cfg, DATA, log, taskLink } from "../util.ts";
import {
  addCustomMcpApp,
  beginMcpOAuthFlow,
  callRemoteMcpTool,
  clearPluginRemoteMcpApps,
  completeMcpOAuthCallback,
  completeMcpOAuthManualUrl,
  disconnectMcpApp,
  listRemoteMcpAppStatuses,
  registerPluginRemoteMcpApp,
  removeCustomMcpApp,
} from "./mcp-oauth.ts";
import {
  listCustomViews,
  removeOrResetCustomView,
  setCustomViewEnabled,
  setCustomViewPinned,
  upsertCustomView,
  validateCustomViewInput,
  type CustomViewSpec,
} from "./custom-views.ts";
import { buildAgentToolName, expandPluginMacros, isReadOnlyMcpTool, sanitizeMcpInputSchema, type ToolAccessPolicy } from "./schema-sanitize.ts";
import { closeAllStdioClients, getOrCreateStdioClient, parsePluginMcpConfig, type McpToolSchema } from "./stdio-mcp.ts";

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

export interface PluginMonitorHook {
  id: string;
  name: string;
  intervalSec: number;
  command: string[];
  cwd?: string;
  timeoutSec?: number;
  enabled?: boolean;
}

export interface DeclaredMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  entry?: string;
  enabled?: boolean;
  manifestFormat?: "ownward" | "claude" | "codex" | "mcp-only";
  larkPrefixes?: string[];
  roles?: string[];
  allowedCommands?: string[];
  shifts?: PluginShiftHook[];
  monitors?: PluginMonitorHook[];
  mcpTools?: DeclaredMcpTool[];
  views?: CustomViewSpec[];
  toolPolicy?: ToolAccessPolicy;
  toolKinds?: AgentSessionKind[];
  notifySource?: string;
  webUrl?: string;
  localPanel?: { id: string; title: string; platform?: string; file: string };
}

export interface PluginRoleSummary {
  id: string;
  name: string;
  scope: string;
  description: string;
  primaryProject: string;
  dirs: string[];
}

export interface PluginNotifyInput {
  key?: string;
  level?: NotifyLevel;
  text: string;
  detail?: string;
  context?: string[];
  link?: string;
  route?: string;
  taskId?: string;
  sessionId?: string;
  threadId?: string;
  roomId?: string;
}

export interface PluginRuntime {
  pluginId: string;
  pluginDir: string;
  manifest: PluginManifest;
  listRoles: () => Promise<PluginRoleSummary[]>;
  dispatchReadOnly: (input: { roleId: string; dir?: string; prompt: string }) => Promise<{ taskId: string; taskUrl: string; roleName: string }>;
  recordRoleCandidate: (input: { roleId: string; text: string; evidence?: string; sourceChatId?: string }) => Promise<{ ok: boolean; candidateId?: string; message?: string }>;
  buildTaskCard: (input: { text: string; context?: string[]; taskId: string; buttonText?: string }) => object;
  notify: (input: PluginNotifyInput) => Promise<boolean>;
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
  realDir: string;
  isSymlink: boolean;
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
const NOTIFY_WINDOW_MS = 10 * 60_000;
const NOTIFY_MAX_PER_WINDOW = 15;

const notifyRateBuckets = new Map<string, number[]>();
const monitorLastRunAt = new Map<string, number>();

function shortHome(p: string, home = homedir()): string {
  return p === home ? "~" : (p.startsWith(home + "/") || p.startsWith(home + "\\")) ? "~" + p.slice(home.length) : p;
}

function removeDirLinkSafe(linkPath: string): void {
  try {
    unlinkSync(linkPath);
  } catch {
    // Windows NTFS 目录 Junction 不能走 DeleteFileW（unlinkSync），需用 RemoveDirectoryW（rmdirSync，绝不递归删目标内容）
    rmdirSync(linkPath);
  }
}

export function defaultPluginsRoot(home?: string): string {
  if (home !== undefined) return join(home, ".ownward", "plugins");
  return process.env.OWNWARD_PLUGINS_ROOT?.trim() || join(homedir(), ".ownward", "plugins");
}

function pluginsStateFile(root: string): string {
  return join(root, ".plugins-state.json");
}

function mcpToolsCacheFile(root: string): string {
  return join(root, ".mcp-tools-cache.json");
}

function readPluginsStateMap(root: string): Record<string, boolean> {
  const f = pluginsStateFile(root);
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writePluginEnabledState(root: string, id: string, enabled: boolean): void {
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const map = readPluginsStateMap(root);
  map[id] = enabled;
  const f = pluginsStateFile(root);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n");
  renameSync(tmp, f);
}

function readMcpToolsCache(root: string): Record<string, DeclaredMcpTool[]> {
  const f = mcpToolsCacheFile(root);
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, DeclaredMcpTool[]> : {};
  } catch {
    return {};
  }
}

function writeMcpToolsCache(root: string, key: string, tools: DeclaredMcpTool[]): void {
  try {
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    const cur = readMcpToolsCache(root);
    cur[key] = tools;
    const f = mcpToolsCacheFile(root);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cur, null, 2) + "\n");
    renameSync(tmp, f);
  } catch {}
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

function parseMonitorHooks(raw: unknown, pluginDir: string): PluginMonitorHook[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PluginMonitorHook[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const cmd = Array.isArray(r.command)
      ? r.command.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => expandPluginMacros(x.trim(), pluginDir))
      : [];
    if (!cmd.length) continue;
    const intervalSec = typeof r.intervalSec === "number" && Number.isFinite(r.intervalSec)
      ? Math.max(30, Math.min(86_400, Math.floor(r.intervalSec)))
      : 180;
    const id = typeof r.id === "string" && r.id.trim()
      ? r.id.trim().replace(/[^a-zA-Z0-9_-]/g, "-")
      : `mon-${i + 1}`;
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : id;
    out.push({
      id,
      name,
      intervalSec,
      command: cmd,
      ...(typeof r.cwd === "string" && r.cwd.trim() ? { cwd: expandPluginMacros(r.cwd.trim(), pluginDir) } : {}),
      ...(typeof r.timeoutSec === "number" && r.timeoutSec > 0 ? { timeoutSec: Math.min(120, Math.floor(r.timeoutSec)) } : {}),
      enabled: r.enabled !== false,
    });
  }
  return out.length ? out : undefined;
}

function parseDeclaredMcpTools(raw: unknown): DeclaredMcpTool[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DeclaredMcpTool[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof (item as any).name !== "string") continue;
    const name = (item as any).name.trim();
    if (!name) continue;
    out.push({
      name,
      description: typeof (item as any).description === "string" ? (item as any).description.trim() : "",
      inputSchema: sanitizeMcpInputSchema((item as any).inputSchema),
      ...((item as any).annotations && typeof (item as any).annotations === "object" ? { annotations: (item as any).annotations } : {}),
    });
  }
  return out.length ? out : undefined;
}

interface LocatedManifest {
  file: string;
  format: PluginManifest["manifestFormat"];
}

export function locatePluginManifest(dir: string): LocatedManifest | null {
  const candidates: LocatedManifest[] = [
    { file: join(dir, "ownward.plugin.json"), format: "ownward" },
    { file: join(dir, "plugin.json"), format: "ownward" },
    { file: join(dir, ".claude-plugin", "plugin.json"), format: "claude" },
    { file: join(dir, ".codex-plugin", "plugin.json"), format: "codex" },
  ];
  for (const c of candidates) {
    if (existsSync(c.file)) return c;
  }
  if (existsSync(join(dir, ".mcp.json")) || existsSync(join(dir, "mcp_config.json"))) {
    return { file: "", format: "mcp-only" };
  }
  return null;
}

function parsePluginManifest(entryName: string, rawInput: any, pluginDir: string, format: PluginManifest["manifestFormat"]): PluginManifest {
  const ext = rawInput?.extensions?.["ai.ownward"];
  const raw = ext && typeof ext === "object" && !Array.isArray(ext) ? { ...rawInput, ...ext } : rawInput;
  if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || !raw.name.trim()) {
    throw new Error("缺少 name 字段");
  }
  // 私有面板走独立入口，不挂通用 HTTP、工具、技能或排班。
  if (raw.localPanel) {
    const { id, title, platform } = raw.localPanel;
    if (format !== "ownward" || id !== entryName || typeof title !== "string" || !title.trim()
      || typeof raw.version !== "string" || !raw.version.trim()
      || (platform !== undefined && typeof platform !== "string"))
      throw new Error("本机面板清单或安装目录名称无效");
    const view = validateCustomViewInput({
      id, name: title, shortName: raw.name, description: raw.description, kind: "iframe",
      iframeUrl: `/api/plugins/${id}/local-panel/`,
    }, "plugin", id);
    return {
      id, name: raw.name.trim(), version: raw.version, entry: "index.js",
      description: view.description, enabled: raw.enabled !== false, manifestFormat: format,
      localPanel: { id, title: view.name, platform, file: locatePluginManifest(pluginDir)!.file }, views: [{ ...view, localOnly: true }],
    };
  }
  const larkPrefixes = Array.isArray(raw.larkPrefixes)
    ? raw.larkPrefixes.filter((x: unknown): x is string => typeof x === "string" && !!x.trim())
    : undefined;
  const roles = strList(raw.roles);
  const allowedCommands = strList(raw.allowedCommands);
  const shifts = parseShiftHooks(raw.shifts);
  const monitors = parseMonitorHooks(raw.monitors, pluginDir);
  const mcpTools = parseDeclaredMcpTools(raw.mcpTools);
  const webUrl = typeof raw.webUrl === "string" && /^https?:\/\//i.test(raw.webUrl.trim()) ? raw.webUrl.trim() : undefined;
  const views: CustomViewSpec[] = [];
  if (Array.isArray(raw.views)) {
    for (const item of raw.views) {
      if (!item || typeof item !== "object") continue;
      try {
        views.push(validateCustomViewInput(item as Record<string, unknown>, "plugin", entryName));
      } catch { /* 跳过非法视图定义，不阻断插件主体加载 */ }
    }
  } else if (webUrl) {
    try {
      views.push(validateCustomViewInput({
        id: `app-${entryName}`.slice(0, 40),
        name: typeof raw.interface?.displayName === "string" && raw.interface.displayName.trim() ? raw.interface.displayName.trim() : raw.name.trim(),
        shortName: raw.name.trim().slice(0, 4),
        description: typeof raw.description === "string" ? raw.description : "",
        icon: "globe",
        kind: "iframe",
        iframeUrl: webUrl,
        enabled: true,
        pinned: false,
      }, "plugin", entryName));
    } catch {}
  }
  const sec = raw.security && typeof raw.security === "object" ? raw.security as Record<string, unknown> : undefined;
  const toolPolicy: ToolAccessPolicy = {
    mode: sec?.mode === "all" ? "all" : "read-only",
    ...(strList(sec?.allowTools) ? { allowTools: strList(sec?.allowTools) } : {}),
    ...(strList(sec?.denyTools) ? { denyTools: strList(sec?.denyTools) } : {}),
  };
  const kindsRaw = strList(raw.toolKinds);
  const toolKinds = kindsRaw?.filter((k): k is AgentSessionKind => (AGENT_SESSION_KINDS as readonly string[]).includes(k));
  const displayName = typeof raw.interface?.displayName === "string" && raw.interface.displayName.trim()
    ? raw.interface.displayName.trim()
    : raw.name.trim();

  return {
    id: entryName,
    name: displayName,
    version: typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.1.0",
    ...(typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.trim() } : {}),
    entry: typeof raw.entry === "string" && raw.entry.trim() ? raw.entry.trim() : "index.ts",
    enabled: raw.enabled !== false,
    manifestFormat: format,
    ...(larkPrefixes?.length ? { larkPrefixes } : {}),
    ...(roles ? { roles } : {}),
    ...(allowedCommands ? { allowedCommands } : {}),
    ...(shifts ? { shifts } : {}),
    ...(monitors ? { monitors } : {}),
    ...(mcpTools ? { mcpTools } : {}),
    ...(views.length ? { views } : {}),
    toolPolicy,
    ...(toolKinds?.length ? { toolKinds } : {}),
    ...(typeof raw.notifySource === "string" && raw.notifySource.trim() ? { notifySource: raw.notifySource.trim() } : {}),
    ...(webUrl ? { webUrl } : {}),
  };
}

function readSkillMarkdown(dir: string, pluginId: string): string | undefined {
  const candidates: string[] = [
    join(dir, "SKILL.md"),
    join(dir, "skills", pluginId, "SKILL.md"),
  ];
  const skillsDir = join(dir, "skills");
  if (existsSync(skillsDir)) {
    try {
      for (const sub of readdirSync(skillsDir).sort()) {
        const sf = join(skillsDir, sub, "SKILL.md");
        if (!candidates.includes(sf)) candidates.push(sf);
      }
    } catch {}
  }
  const chunks: string[] = [];
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    try {
      const content = readFileSync(f, "utf8").trim();
      if (content) chunks.push(content);
    } catch {}
  }
  if (!chunks.length) return undefined;
  return chunks.join("\n\n---\n\n").slice(0, 14_000);
}

function allowPluginNotify(pluginId: string, nowMs = Date.now()): boolean {
  const prev = (notifyRateBuckets.get(pluginId) || []).filter((ts) => nowMs - ts < NOTIFY_WINDOW_MS);
  if (prev.length >= NOTIFY_MAX_PER_WINDOW) return false;
  prev.push(nowMs);
  notifyRateBuckets.set(pluginId, prev);
  return true;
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
    notify: async ({ key, level = "fyi", text, detail, context, link, route, taskId, sessionId, threadId, roomId }) => {
      if (cfg.prerelease?.enabled === true) return false;
      if (!text?.trim()) return false;
      if (!allowPluginNotify(manifest.id)) {
        log(`plugin [${manifest.id}] notify throttled (> ${NOTIFY_MAX_PER_WINDOW} / 10min)`);
        return false;
      }
      return await notify(text.trim(), {
        source: manifest.notifySource || manifest.id,
        level,
        key: key ? `plugin:${manifest.id}:${key}` : undefined,
        detail,
        context,
        link,
        route,
        taskId,
        sessionId,
        threadId,
        roomId,
      });
    },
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
  notifyRateBuckets.clear();
  monitorLastRunAt.clear();
  closeAllStdioClients();
  clearPluginRemoteMcpApps();
}

function registerStdioToolsForPlugin(
  manifest: PluginManifest,
  tools: readonly McpToolSchema[],
  callFn: (toolName: string, args: Record<string, unknown>) => Promise<unknown>,
): string[] {
  const registered: string[] = [];
  const kinds = manifest.toolKinds ?? AGENT_SESSION_KINDS;
  const policy = manifest.toolPolicy ?? { mode: "read-only" };
  for (const t of tools.slice(0, 25)) {
    if (!isReadOnlyMcpTool(t, policy)) continue;
    const exposedName = buildAgentToolName(manifest.id, t.name);
    registerAgentTool({
      name: exposedName,
      description: `[${manifest.name}] ${t.description || t.name}`.slice(0, 800),
      inputSchema: sanitizeMcpInputSchema(t.inputSchema),
      annotations: { readOnlyHint: policy.mode !== "all", ...(t.annotations || {}) },
      kinds,
      handler: async (_caller, args) => await callFn(t.name, args),
    });
    registered.push(exposedName);
  }
  return registered;
}

export async function loadPlugins(opts: { root?: string; force?: boolean; discoverStdio?: boolean } = {}): Promise<PluginInstance[]> {
  const root = resolve(opts.root ?? defaultPluginsRoot());
  // 刷新、软链接入和开关可能同时发生。串行提交清单，避免重复启动插件实例。
  while (loading) await loading.catch(() => {});
  if (!opts.force && loadedPlugins && loadedRoot === root) {
    return [...loadedPlugins.values()];
  }
  loading = scanPlugins(root, opts.discoverStdio);
  try { return await loading; }
  finally { loading = undefined; }
}

let loading: Promise<PluginInstance[]> | undefined;

async function scanPlugins(root: string, discoverStdio?: boolean): Promise<PluginInstance[]> {
  clearPluginRemoteMcpApps();
  const map = new Map<string, PluginInstance>();
  if (!existsSync(root)) {
    await reconcileLocalPanels(root, map);
    loadedPlugins = map;
    loadedRoot = root;
    return [];
  }

  const enabledOverrides = readPluginsStateMap(root);
  const toolsCache = readMcpToolsCache(root);

  for (const entryName of readdirSync(root).sort()) {
    if (!PLUGIN_ID_RE.test(entryName)) continue;
    const dir = join(root, entryName);
    let isSymlink = false;
    let realDir = dir;
    try {
      const st = lstatSync(dir);
      isSymlink = st.isSymbolicLink();
      if (!st.isDirectory() && !isSymlink) continue;
      realDir = realpathSync(dir);
    } catch {
      continue;
    }
    const displayDir = isSymlink ? `${shortHome(dir)} → ${shortHome(realDir)}` : shortHome(dir);
    const located = locatePluginManifest(realDir);
    if (!located) continue;

    let manifest: PluginManifest;
    try {
      const raw = located.file
        ? JSON.parse(readFileSync(located.file, "utf8"))
        : { name: entryName, version: "0.1.0" };
      manifest = parsePluginManifest(entryName, raw, realDir, located.format);
      if (entryName in enabledOverrides) {
        manifest.enabled = enabledOverrides[entryName]!;
      }
    } catch (e) {
      map.set(entryName, {
        manifest: { id: entryName, name: entryName, version: "0.0.0", enabled: false },
        dir,
        realDir,
        isSymlink,
        displayDir,
        state: "error",
        error: `清单解析失败：${e instanceof Error ? e.message : String(e)}`,
        toolNames: [],
      });
      continue;
    }

    if (manifest.localPanel) {
      if (cfg.prerelease?.enabled || (manifest.localPanel.platform && manifest.localPanel.platform !== process.platform)) continue;
      map.set(entryName, { manifest, dir, realDir, isSymlink, displayDir, toolNames: [],
        state: manifest.enabled === false ? "disabled" : "ready" });
      continue;
    }
    const skillMarkdown = readSkillMarkdown(realDir, entryName);

    if (manifest.enabled === false) {
      map.set(entryName, {
        manifest,
        dir,
        realDir,
        isSymlink,
        displayDir,
        state: "disabled",
        ...(skillMarkdown ? { skillMarkdown } : {}),
        toolNames: [],
      });
      continue;
    }

    const toolNames: string[] = [];
    let handleHttp: PluginInstance["handleHttp"] | undefined;
    let handleLarkText: PluginInstance["handleLarkText"] | undefined;

    try {
      // 1) 加载标准 `.mcp.json` / `mcp_config.json`（HTTP 连接器 + Stdio 按需桥接）
      const mcpCfg = parsePluginMcpConfig(realDir);
      for (const httpSpec of mcpCfg.http) {
        const appId = mcpCfg.http.length === 1 ? manifest.id : `${manifest.id}-${httpSpec.name}`.slice(0, 40);
        registerPluginRemoteMcpApp({
          id: appId,
          name: manifest.name,
          description: manifest.description || `插件 ${manifest.name} 声明的远程 MCP`,
          category: "plugin",
          mcpUrl: httpSpec.url,
          policy: manifest.toolPolicy ?? { mode: "read-only" },
        });
      }
      for (const stdioSpec of mcpCfg.stdio) {
        const clientKey = `${realDir}:${stdioSpec.name}`;
        const client = getOrCreateStdioClient(clientKey, stdioSpec, manifest.toolPolicy);
        const cacheKey = `${manifest.id}:${manifest.version}:${stdioSpec.name}`;
        let declared: McpToolSchema[] | undefined = manifest.mcpTools ?? toolsCache[cacheKey];
        if (!declared && discoverStdio) {
          declared = await client.listTools();
          writeMcpToolsCache(root, cacheKey, declared);
        } else if (!declared && process.env.OWNWARD_TEST !== "1") {
          // 后台异步探测并写入缓存，绝不阻塞 daemon <3s 冷启动预算
          void client.listTools().then((discovered) => {
            writeMcpToolsCache(root, cacheKey, discovered);
            registerStdioToolsForPlugin(manifest, discovered, (n, a) => client.callTool(n, a));
          }).catch((err) => log(`plugin [${entryName}] stdio toolswarmup skipped: ${err instanceof Error ? err.message : err}`));
        }
        if (declared?.length) {
          toolNames.push(...registerStdioToolsForPlugin(manifest, declared, (n, a) => client.callTool(n, a)));
        }
      }

      // 2) 加载可选的本地 JS/TS 入口（`index.ts` / `index.js`）
      const entryPath = resolve(realDir, manifest.entry || "index.ts");
      if (!isStrictlyWithin(realDir, entryPath)) {
        throw new Error("entry 路径越界");
      }
      if (existsSync(entryPath)) {
        const mod = await import(`${pathToFileURL(entryPath).href}?v=${encodeURIComponent(manifest.version)}`);
        const rawObj = (mod.default && typeof mod.default === "object" ? mod.default : mod) as Record<string, any>;
        const rt = runtimeFor(manifest, realDir);
        const pluginObj = typeof rawObj.setup === "function" ? (await rawObj.setup(rt)) || rawObj : rawObj;
        if (Array.isArray(pluginObj.tools)) {
          for (const tool of pluginObj.tools as AgentToolDef[]) {
            if (tool && typeof tool.name === "string" && typeof tool.handler === "function") {
              registerAgentTool(tool);
              if (!toolNames.includes(tool.name)) toolNames.push(tool.name);
            }
          }
        }
        if (typeof pluginObj.handleHttp === "function") handleHttp = pluginObj.handleHttp;
        if (typeof pluginObj.handleLarkText === "function") handleLarkText = pluginObj.handleLarkText;
      }

      map.set(entryName, {
        manifest,
        dir,
        realDir,
        isSymlink,
        displayDir,
        state: "ready",
        ...(skillMarkdown ? { skillMarkdown } : {}),
        toolNames,
        ...(handleHttp ? { handleHttp } : {}),
        ...(handleLarkText ? { handleLarkText } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`plugin [${entryName}] load error: ${msg}`);
      map.set(entryName, {
        manifest,
        dir,
        realDir,
        isSymlink,
        displayDir,
        state: "error",
        error: msg,
        ...(skillMarkdown ? { skillMarkdown } : {}),
        toolNames: [],
      });
    }
  }

  await reconcileLocalPanels(root, map);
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
    const enabledOverrides = readPluginsStateMap(root);
    try {
      for (const entryName of readdirSync(root).sort()) {
        if (!PLUGIN_ID_RE.test(entryName)) continue;
        let realDir = join(root, entryName);
        try { realDir = realpathSync(realDir); } catch { continue; }
        const located = locatePluginManifest(realDir);
        if (!located) continue;
        try {
          const raw = located.file ? JSON.parse(readFileSync(located.file, "utf8")) : { name: entryName };
          const manifest = parsePluginManifest(entryName, raw, realDir, located.format);
          if (entryName in enabledOverrides) manifest.enabled = enabledOverrides[entryName]!;
          if (manifest.enabled === false) continue;
          manifestsAndSkills.push({ manifest, skillMarkdown: readSkillMarkdown(realDir, entryName) });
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
  if (!list.some((p) => p.state === "ready" && p.manifest.shifts?.length)) return 0;
  const added = mutateShifts(shiftRoot, (existing) => registerPluginShifts(existing, list, opts.nowMs ?? Date.now()));
  if (added) log(`plugins: 同步了 ${added} 条插件定时钩子至 shifts.json`);
  return added ?? 0;
}

function registerPluginShifts(existing: ShiftJob[], list: PluginInstance[], nowMs: number): number | undefined {
  const existingIds = new Set(existing.map((j) => j.id));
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
  return added || undefined;
}

/** 执行一次已到期的插件轻量无状态监控命令（如 `ownup` 盘中信号增量扫描），将结构化 alerts 推入通知流。 */
export async function runPluginMonitorsOnce(opts: { root?: string; nowMs?: number; force?: boolean } = {}): Promise<number> {
  if (cfg.prerelease?.enabled === true) return 0;
  const nowMs = opts.nowMs ?? Date.now();
  const list = await loadPlugins({ root: opts.root });
  let sent = 0;

  for (const p of list) {
    if (p.state !== "ready" || !p.manifest.monitors?.length) continue;
    const rt = runtimeFor(p.manifest, p.realDir);
    for (const mon of p.manifest.monitors) {
      if (mon.enabled === false) continue;
      const key = `${p.manifest.id}:${mon.id}`;
      const prevAt = monitorLastRunAt.get(key) ?? 0;
      if (!opts.force && nowMs - prevAt < mon.intervalSec * 1000) continue;
      monitorLastRunAt.set(key, nowMs);
      try {
        const proc = Bun.spawn(mon.command, {
          cwd: mon.cwd || p.realDir,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, NO_COLOR: "1" },
        });
        const timeoutMs = (mon.timeoutSec ?? 30) * 1000;
        const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
        let out = "", err = "", code = 1;
        try {
          [out, err, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (code !== 0) {
          log(`plugin monitor [${key}] exit ${code}: ${(err || out).trim().slice(0, 200)}`);
          continue;
        }
        const trimmed = out.trim();
        if (!trimmed) continue;
        const jsonStart = trimmed.search(/[\[{]/);
        if (jsonStart < 0) continue;
        const parsed = JSON.parse(trimmed.slice(jsonStart));
        const alerts = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.alerts) ? parsed.alerts : [];
        for (const a of alerts) {
          if (!a || typeof a !== "object") continue;
          const text = typeof a.text === "string" ? a.text : typeof a.title === "string" ? a.title : "";
          if (!text.trim()) continue;
          const level: NotifyLevel = a.level === "act" || a.level === "silent" ? a.level : "fyi";
          await rt.notify({
            key: typeof a.key === "string" ? a.key : undefined,
            level,
            text,
            detail: typeof a.detail === "string" ? a.detail : typeof a.body === "string" ? a.body : undefined,
            context: Array.isArray(a.context) ? a.context.filter((x: unknown): x is string => typeof x === "string") : undefined,
            link: typeof a.link === "string" ? a.link : undefined,
            route: typeof a.route === "string" ? a.route : undefined,
            taskId: typeof a.taskId === "string" ? a.taskId : undefined,
            sessionId: typeof a.sessionId === "string" ? a.sessionId : undefined,
            threadId: typeof a.threadId === "string" ? a.threadId : undefined,
            roomId: typeof a.roomId === "string" ? a.roomId : undefined,
          });
          sent++;
        }
      } catch (e) {
        log(`plugin monitor [${key}] error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return sent;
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
  const enabledOverrides = readPluginsStateMap(root);
  try {
    for (const entryName of readdirSync(root)) {
      if (!PLUGIN_ID_RE.test(entryName)) continue;
      let realDir = join(root, entryName);
      try { realDir = realpathSync(realDir); } catch { continue; }
      const located = locatePluginManifest(realDir);
      if (!located || !located.file) continue;
      try {
        const m = parsePluginManifest(entryName, JSON.parse(readFileSync(located.file, "utf8")), realDir, located.format);
        if (entryName in enabledOverrides) m.enabled = enabledOverrides[entryName]!;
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
        pluginDir: pObj.realDir,
        manifest: pObj.manifest,
        runtime: runtimeFor(pObj.manifest, pObj.realDir),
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

/** 切换插件启停状态（写入外置 `.plugins-state.json`，绝不污染插件源码目录）。 */
function isLocalPanelDir(dir: string) {
  const file = locatePluginManifest(dir)?.file;
  if (!file) return false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return !!(raw.localPanel || raw.extensions?.["ai.ownward"]?.localPanel);
  } catch { return true; }
}

function linkId(targetDir: string, id?: string) {
  return (id?.trim() || basename(targetDir)).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

export async function togglePlugin(id: string, enabled: boolean, opts: { root?: string } = {}): Promise<PluginInstance[]> {
  if (!PLUGIN_ID_RE.test(id)) throw new Error(`插件 ID 不合法：${id}`);
  const root = resolve(opts.root ?? defaultPluginsRoot());
  const pluginDir = join(root, id);
  if (!existsSync(pluginDir)) throw new Error(`未找到插件：${id}`);
  let realDir = pluginDir;
  try { realDir = realpathSync(pluginDir); } catch { throw new Error(`插件链接已失效：${id}`); }
  if (!locatePluginManifest(realDir)) throw new Error(`目录不是有效的插件包：${id}`);
  if (!enabled && isLocalPanelDir(realDir)) revokePanel(root, id);
  writePluginEnabledState(root, id, Boolean(enabled));
  return await loadPlugins({ root, force: true });
}

/** 将本地插件仓库以符号链接方式接入 `~/.ownward/plugins/<id>`。 */
export async function linkPlugin(
  targetPath: string,
  opts: { id?: string; root?: string; replace?: boolean } = {},
): Promise<{ id: string; linkPath: string; targetDir: string }> {
  const targetDir = realpathSync(resolve(targetPath));
  if (!locatePluginManifest(targetDir)) {
    throw new Error(`目录缺少插件清单（ownward.plugin.json / plugin.json / .claude-plugin / .codex-plugin / .mcp.json）：${targetDir}`);
  }
  const inferredId = linkId(targetDir, opts.id);
  if (!PLUGIN_ID_RE.test(inferredId)) {
    throw new Error(`插件 ID 不合法：${inferredId}`);
  }
  const root = resolve(opts.root ?? defaultPluginsRoot());
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const linkPath = join(root, inferredId);
  if (isLocalPanelDir(targetDir)) {
    const located = locatePluginManifest(targetDir)!;
    const raw = JSON.parse(readFileSync(located.file, "utf8"));
    const meta = parsePluginManifest(inferredId, raw, targetDir, located.format);
    panelEntry(targetDir);
    if (meta.localPanel?.id !== inferredId) throw new Error("请使用插件原始目录名接入本机面板");
    if (meta.localPanel.platform && meta.localPanel.platform !== process.platform) throw new Error("此插件不支持当前系统");
  }
  if (existsSync(linkPath)) {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      removeDirLinkSafe(linkPath);
    } else if (opts.replace) {
      rmSync(linkPath, { recursive: true, force: true });
    } else {
      throw new Error(`目标位置已存在非符号链接目录 ${linkPath}（如需替换请传 --replace）`);
    }
  }
  if (isLocalPanelDir(targetDir)) revokePanel(root, inferredId);
  symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
  await loadPlugins({ root, force: true, discoverStdio: true });
  return { id: inferredId, linkPath, targetDir };
}

export async function unlinkPlugin(id: string, opts: { root?: string; force?: boolean } = {}): Promise<boolean> {
  if (!PLUGIN_ID_RE.test(id)) throw new Error(`插件 ID 不合法：${id}`);
  const root = resolve(opts.root ?? defaultPluginsRoot());
  const linkPath = join(root, id);
  if (!existsSync(linkPath)) return false;
  const st = lstatSync(linkPath);
  if (st.isSymbolicLink()) {
    if (isLocalPanelDir(linkPath)) revokePanel(root, id);
    removeDirLinkSafe(linkPath);
  } else if (opts.force) {
    rmSync(linkPath, { recursive: true, force: true });
  } else {
    throw new Error(`${linkPath} 是普通目录而非符号链接；为防误删源码，请确认后传 --force`);
  }
  await loadPlugins({ root, force: true });
  return true;
}

function serializePluginList(list: PluginInstance[], root: string, local?: boolean) {
  return {
    ok: true,
    pluginsRoot: shortHome(resolve(root)),
    plugins: list.filter(x => !x.manifest.localPanel || local).map((x) => ({
      id: x.manifest.id,
      name: x.manifest.name,
      version: x.manifest.version,
      description: x.manifest.description || "",
      displayDir: x.displayDir,
      isSymlink: x.isSymlink,
      manifestFormat: x.manifest.manifestFormat || "ownward",
      enabled: x.manifest.enabled !== false,
      state: x.state,
      error: x.error,
      tools: x.toolNames,
      larkPrefixes: x.manifest.larkPrefixes ?? [],
      roles: x.manifest.roles ?? [],
      allowedCommands: x.manifest.allowedCommands ?? [],
      hasSkill: Boolean(x.skillMarkdown),
      shiftsCount: x.manifest.shifts?.length ?? 0,
      monitorsCount: x.manifest.monitors?.length ?? 0,
      ...(x.manifest.localPanel ? { panelTitle: x.manifest.localPanel.title } : {}),
      ...(x.manifest.webUrl ? { webUrl: x.manifest.webUrl } : {}),
    })),
  };
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function oauthCallbackOrigin(url: URL, appId: string): string {
  if (url.hostname === "127.0.0.1") return `http://localhost:${url.port || cfg.dashboard?.port || 4517}`;
  if (url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "[::1]") return url.origin;

  // TLS 在反代终结。回调只能升级到已配置的同主机工作台，保留非默认端口。
  const workbench = URL.parse(cfg.notify?.workbenchUrl || "");
  if (workbench?.protocol === "https:" && !workbench.username && !workbench.password
    && workbench.pathname === "/" && !workbench.search && !workbench.hash
    && workbench.origin === new URL(`https://${url.host}`).origin) return workbench.origin;

  if (appId === "ibkr") throw new Error("IBKR 远程授权需要 HTTPS。请将 notify.workbenchUrl 设为当前工作台的 HTTPS 根地址，或在主机上从 localhost 发起授权。");
  return url.origin;
}

function renderOAuthCallbackHtml(result: { ok: boolean; appId?: string; appName?: string; message: string }): string {
  const payload = JSON.stringify({ type: "ownward-oauth-complete", ok: result.ok, appId: result.appId || "", message: result.message }).replaceAll("<", "\\u003c");
  const statusColor = result.ok ? "#1A7F4E" : "#C73342";
  const title = result.ok ? "连接成功" : "连接未完成";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Ownward</title>
${BRAND_FAVICON_LINK_TAG}
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #F5F3EE; color: #1B1A17; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
  .card { background: #FFFFFF; border: 1px solid #D6D1C7; border-radius: 10px; padding: 24px 28px; max-width: 440px; width: 100%; }
  h1 { font-size: 18px; margin: 0 0 10px; color: ${statusColor}; }
  p { font-size: 14px; line-height: 1.6; color: #5A574F; margin: 0 0 18px; }
  a { display: inline-block; padding: 7px 14px; border-radius: 6px; background: #176FC1; color: #fff; text-decoration: none; font-size: 13px; font-weight: 500; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${escapeHtml(result.message)}</p>
    <a href="/?tab=portfolio">返回 Ownward 工作台</a>
  </div>
  <script>
    try {
      const msg = ${payload};
      if (typeof BroadcastChannel !== "undefined") {
        const ch = new BroadcastChannel("ownward-oauth");
        ch.postMessage(msg);
        ch.close();
      }
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(msg, window.location.origin);
        if (msg.ok) setTimeout(() => window.close(), 900);
      }
    } catch {}
  </script>
</body>
</html>`;
}

export async function routePlugins(
  req: Request,
  url: URL,
  opts: { root?: string; dataRoot?: string; fetchImpl?: typeof fetch; local?: boolean } = {},
): Promise<Response | null> {
  const p = url.pathname;
  const root = opts.root ?? defaultPluginsRoot();
  const dataRoot = opts.dataRoot ?? DATA;
  const denied = () => Response.json({ ok: false, msg: "请在本机工作台管理本机插件" }, { status: 403 });
  const collectPluginViews = async (): Promise<CustomViewSpec[]> => {
    const list = await loadPlugins({ root });
    const out: CustomViewSpec[] = [];
    for (const plg of list) {
      if (plg.state !== "ready" || !plg.manifest.views?.length || (plg.manifest.localPanel && !opts.local)) continue;
      out.push(...plg.manifest.views);
    }
    return out;
  };

  if (req.method === "GET" && p === "/api/plugins") {
    const list = await loadPlugins({ root, force: url.searchParams.get("refresh") === "1" });
    return new Response(JSON.stringify(serializePluginList(list, root, opts.local)), { headers: { "Content-Type": "application/json" } });
  }

  if (req.method === "POST" && p === "/api/plugins/link") {
    try {
      const body = await req.json().catch(() => ({})) as { targetDir?: unknown; id?: unknown; replace?: unknown };
      const targetDir = typeof body.targetDir === "string" ? body.targetDir.trim() : "";
      if (!targetDir) return new Response(JSON.stringify({ ok: false, msg: "缺少本地插件目录路径 targetDir" }), { status: 400, headers: { "Content-Type": "application/json" } });
      const target = realpathSync(resolve(targetDir.startsWith("~/") ? join(homedir(), targetDir.slice(2)) : targetDir));
      const id = linkId(target, typeof body.id === "string" ? body.id : undefined);
      if (!opts.local && (isLocalPanelDir(target) || (PLUGIN_ID_RE.test(id) && isLocalPanelDir(join(root, id))))) return denied();
      const linked = await linkPlugin(target, {
        root,
        ...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
        replace: body.replace === true,
      });
      const list = await loadPlugins({ root, force: true });
      return new Response(JSON.stringify({ ...serializePluginList(list, root, opts.local), linked }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/unlink") {
    try {
      const body = await req.json().catch(() => ({})) as { id?: unknown };
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return new Response(JSON.stringify({ ok: false, msg: "缺少插件 id" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (!opts.local && PLUGIN_ID_RE.test(id) && isLocalPanelDir(join(root, id))) return denied();
      const ok = await unlinkPlugin(id, { root });
      const list = await loadPlugins({ root, force: true });
      return new Response(JSON.stringify({ ...serializePluginList(list, root, opts.local), removed: ok }), { status: ok ? 200 : 404, headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "GET" && p === "/api/plugins/views") {
    const pViews = await collectPluginViews();
    return new Response(JSON.stringify({ ok: true, ...listCustomViews(pViews, dataRoot) }), { headers: { "Content-Type": "application/json" } });
  }

  if (req.method === "POST" && p === "/api/plugins/views") {
    try {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const pViews = await collectPluginViews();
      const saved = upsertCustomView(body, pViews, dataRoot);
      return new Response(JSON.stringify({ ok: true, ...saved }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/views/pin") {
    try {
      const body = await req.json().catch(() => ({})) as { id?: unknown; pinned?: unknown };
      const id = typeof body.id === "string" ? body.id : "";
      if (!id || typeof body.pinned !== "boolean") {
        return new Response(JSON.stringify({ ok: false, msg: "需要 id 与布尔值 pinned" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const pViews = await collectPluginViews();
      return new Response(JSON.stringify({ ok: true, ...setCustomViewPinned(id, body.pinned, pViews, dataRoot) }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/views/toggle") {
    try {
      const body = await req.json().catch(() => ({})) as { id?: unknown; enabled?: unknown };
      const id = typeof body.id === "string" ? body.id : "";
      if (!id || typeof body.enabled !== "boolean") {
        return new Response(JSON.stringify({ ok: false, msg: "需要 id 与布尔值 enabled" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const pViews = await collectPluginViews();
      return new Response(JSON.stringify({ ok: true, ...setCustomViewEnabled(id, body.enabled, pViews, dataRoot) }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/views/remove") {
    const body = await req.json().catch(() => ({})) as { id?: unknown };
    const id = typeof body.id === "string" ? body.id : "";
    const pViews = await collectPluginViews();
    const res = removeOrResetCustomView(id, pViews, dataRoot);
    return new Response(JSON.stringify(res), { status: res.ok ? 200 : 404, headers: { "Content-Type": "application/json" } });
  }

  if (req.method === "POST" && p === "/api/plugins/views/mcp-data") {
    try {
      const body = await req.json().catch(() => ({})) as { appId?: unknown; toolName?: unknown; args?: unknown };
      const appId = typeof body.appId === "string" ? body.appId.trim() : "";
      const toolName = typeof body.toolName === "string" ? body.toolName.trim() : "";
      const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args as Record<string, unknown> : {};
      if (!appId || !toolName) return new Response(JSON.stringify({ ok: false, msg: "缺少 appId 或 toolName" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (!isReadOnlyMcpTool({ name: toolName })) {
        return new Response(JSON.stringify({ ok: false, msg: `安全策略拦截：视图仅允许调用只读工具 (${toolName})` }), { status: 403, headers: { "Content-Type": "application/json" } });
      }
      if (appId === "local") {
        const { findAgentTool, loadAgentTools } = await import("../agent-tool-registry.ts");
        await loadAgentTools();
        const tool = findAgentTool(toolName, "org-main");
        if (!tool) return new Response(JSON.stringify({ ok: false, msg: `未找到本地工具: ${toolName}` }), { status: 404, headers: { "Content-Type": "application/json" } });
        const data = await tool.handler({ mainTask: {} as any, sessionLive: false, kind: "org-main" }, args);
        return new Response(JSON.stringify({ ok: true, data }), { headers: { "Content-Type": "application/json" } });
      }
      const data = await callRemoteMcpTool(appId, toolName, args, { dataRoot, fetchImpl: opts.fetchImpl });
      return new Response(JSON.stringify({ ok: true, data }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
  }

  if (req.method === "GET" && p === "/api/plugins/apps") {
    await loadPlugins({ root });
    return new Response(JSON.stringify({
      ok: true,
      apps: listRemoteMcpAppStatuses(dataRoot),
    }), { headers: { "Content-Type": "application/json" } });
  }

  if (req.method === "POST" && p === "/api/plugins/oauth/start") {
    try {
      await loadPlugins({ root });
      const body = await req.json().catch(() => ({})) as { appId?: unknown; clientId?: unknown; clientSecret?: unknown };
      const appId = typeof body.appId === "string" ? body.appId.trim().toLowerCase() : "";
      if (!appId) {
        return new Response(JSON.stringify({ ok: false, msg: "缺少 appId" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const started = await beginMcpOAuthFlow(appId, {
        callbackOrigin: oauthCallbackOrigin(url, appId),
        ...(typeof body.clientId === "string" && body.clientId.trim() ? { clientId: body.clientId.trim() } : {}),
        ...(typeof body.clientSecret === "string" && body.clientSecret.trim() ? { clientSecret: body.clientSecret.trim() } : {}),
        dataRoot,
        fetchImpl: opts.fetchImpl,
      });
      return new Response(JSON.stringify({ ok: true, ...started }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  if (req.method === "GET" && p === "/api/plugins/oauth/callback") {
    const done = await completeMcpOAuthCallback(url.searchParams, { fetchImpl: opts.fetchImpl });
    return new Response(renderOAuthCallbackHtml(done), {
      status: done.ok ? 200 : 400,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  if (req.method === "POST" && p === "/api/plugins/oauth/complete") {
    const body = await req.json().catch(() => ({})) as { callbackUrl?: unknown };
    const rawUrl = typeof body.callbackUrl === "string" ? body.callbackUrl : "";
    const done = await completeMcpOAuthManualUrl(rawUrl, { fetchImpl: opts.fetchImpl });
    return new Response(JSON.stringify({
      ok: done.ok,
      msg: done.message,
      ...(done.appId ? { appId: done.appId } : {}),
      apps: listRemoteMcpAppStatuses(dataRoot),
    }), {
      status: done.ok ? 200 : 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (req.method === "POST" && p === "/api/plugins/oauth/disconnect") {
    try {
      const body = await req.json().catch(() => ({})) as { appId?: unknown };
      const appId = typeof body.appId === "string" ? body.appId.trim().toLowerCase() : "";
      if (!appId) {
        return new Response(JSON.stringify({ ok: false, msg: "缺少 appId" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      await disconnectMcpApp(appId, { dataRoot, fetchImpl: opts.fetchImpl });
      return new Response(JSON.stringify({ ok: true, apps: listRemoteMcpAppStatuses(dataRoot) }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/custom-apps") {
    try {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      addCustomMcpApp({
        id: String(body.id || ""),
        name: String(body.name || ""),
        description: typeof body.description === "string" ? body.description : undefined,
        mcpUrl: String(body.mcpUrl || ""),
        scopes: Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === "string") : undefined,
        bearerTokenEnv: typeof body.bearerTokenEnv === "string" ? body.bearerTokenEnv : undefined,
        readOnly: body.readOnly !== false,
      }, dataRoot);
      return new Response(JSON.stringify({ ok: true, apps: listRemoteMcpAppStatuses(dataRoot) }), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, msg: e instanceof Error ? e.message : String(e) }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  if (req.method === "POST" && p === "/api/plugins/custom-apps/remove") {
    const body = await req.json().catch(() => ({})) as { appId?: unknown };
    const appId = typeof body.appId === "string" ? body.appId.trim().toLowerCase() : "";
    const removed = removeCustomMcpApp(appId, dataRoot);
    return new Response(JSON.stringify({ ok: removed, apps: listRemoteMcpAppStatuses(dataRoot) }), {
      status: removed ? 200 : 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const toggleMatch = /^\/api\/plugins\/([a-z0-9][a-z0-9-]{1,39})\/toggle$/.exec(p);
  if (req.method === "POST" && toggleMatch) {
    try {
      const body = await req.json().catch(() => ({})) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") {
        return new Response(JSON.stringify({ ok: false, message: "缺少布尔字段 enabled" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      if (!opts.local && isLocalPanelDir(join(root, toggleMatch[1]!))) return denied();
      const list = await togglePlugin(toggleMatch[1]!, body.enabled, { root });
      return new Response(JSON.stringify(serializePluginList(list, root, opts.local)), { headers: { "Content-Type": "application/json" } });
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
