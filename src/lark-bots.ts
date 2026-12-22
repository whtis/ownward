// 飞书多机器人注册表与凭据管理：
// - config.json（connectors.lark.bots）只存非敏感绑定元数据（profile / appId / target / ownerOpenId / enabled）；
// - App Secret 永不写入 Ownward config.json 或日志，而是通过 `lark-cli profile add --app-secret-stdin` 写入 lark-cli 安全凭据存储；
// - Feishu open_id 按应用隔离，每个绑定独立维护自己的 ownerOpenId（支持自动读取已登录 profile、手机号/邮箱反查、或 1 键配对码捕获）。
import { randomBytes } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { connectorConfig } from "./connector-config.ts";
import { loadTasks } from "./dispatch.ts";
import { cfg, log, run, type RunResult } from "./util.ts";

export type LarkBotTarget = { kind: "assistant" } | { kind: "role"; roleId: string };

export interface LarkBotBinding {
  id: string;
  profile: string;
  appId?: string;
  label?: string;
  target: LarkBotTarget;
  ownerOpenId: string;
  enabled: boolean;
}

export interface LarkCliProfileInfo {
  name: string;
  appId: string;
  brand: "feishu" | "lark";
  active: boolean;
  user?: string;
  tokenStatus?: string;
  ownerOpenId?: string;
}

export interface LarkBotReadiness {
  ok: boolean;
  botName?: string;
  messageReady?: boolean;
  cardReady?: boolean;
  warnings: string[];
  error?: string;
}

export interface LarkPairingStatus {
  pairId: string;
  profile: string;
  code: string;
  status: "waiting" | "matched" | "expired" | "error";
  ownerOpenId?: string;
  error?: string;
  expiresAt: string;
}

const OPEN_ID_RE = /^ou_[\w-]{6,128}$/;
const APP_ID_RE = /^(?:cli|app)_[a-zA-Z0-9_-]{3,64}$/;
const BOT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PROFILE_NAME_RE = /^[^\x00-\x1f\x7f-][^\x00-\x1f\x7f]{0,63}$/;
const FORBIDDEN_SECRET_KEY_RE = /(?:secret|password|token|credential|api[-_]?key)/i;

let botsRun: typeof run = run;
export function useLarkBotsRunForTest(fn: typeof run | null): void {
  botsRun = fn ?? run;
}

export function larkTargetKey(target: LarkBotTarget): string {
  return target.kind === "assistant" ? "assistant" : `role:${target.roleId}`;
}

export function sanitizeBotId(seed: string): string {
  const cleaned = seed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 48);
  return cleaned || `bot-${randomBytes(3).toString("hex")}`;
}

export function sanitizeProfileName(seed: string, appId: string): string {
  const trimmed = seed.replace(/[\x00-\x1f\x7f]/g, "").trim().replace(/^-+/, "").slice(0, 48).trim();
  if (trimmed && PROFILE_NAME_RE.test(trimmed)) return trimmed;
  return `ownward-${appId.slice(-8)}`;
}

export function validateLarkBotBindings(
  raw: unknown,
  basePath = "/connectors/lark/bots",
): { ok: true; bots: LarkBotBinding[] } | { ok: false; issues: { path: string; message: string }[] } {
  if (!Array.isArray(raw)) {
    return { ok: false, issues: [{ path: basePath, message: "必须是机器人绑定数组" }] };
  }
  if (raw.length > 32) {
    return { ok: false, issues: [{ path: basePath, message: "最多绑定 32 个飞书机器人" }] };
  }
  const issues: { path: string; message: string }[] = [];
  const bots: LarkBotBinding[] = [];
  const seenIds = new Set<string>();
  const seenProfiles = new Set<string>();
  const seenTargets = new Set<string>();

  for (const [idx, item] of raw.entries()) {
    const p = `${basePath}/${idx}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      issues.push({ path: p, message: "机器人绑定项必须是对象" });
      continue;
    }
    const obj = item as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
        issues.push({ path: `${p}/${k}`, message: "严禁将 App Secret 或令牌写入 config.json，请通过绑定接口写入 lark-cli 安全凭据存储" });
      }
    }
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id || !BOT_ID_RE.test(id)) {
      issues.push({ path: `${p}/id`, message: "机器人 id 需以字母或数字开头，仅含字母/数字/._-" });
    } else if (seenIds.has(id)) {
      issues.push({ path: `${p}/id`, message: `机器人 id 重复：${id}` });
    } else {
      seenIds.add(id);
    }

    const profile = typeof obj.profile === "string" ? obj.profile.trim() : "";
    if (!profile || !PROFILE_NAME_RE.test(profile)) {
      issues.push({ path: `${p}/profile`, message: "必须指定有效的 lark-cli profile 名称" });
    } else if (seenProfiles.has(profile)) {
      issues.push({ path: `${p}/profile`, message: `同一个飞书机器人 profile（${profile}）不能重复绑定` });
    } else {
      seenProfiles.add(profile);
    }

    const appId = typeof obj.appId === "string" ? obj.appId.trim() : "";
    if (appId && !APP_ID_RE.test(appId)) {
      issues.push({ path: `${p}/appId`, message: "appId 格式应为 cli_... 或 app_..." });
    }

    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 64) : "";
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : null;
    if (enabled === null) {
      issues.push({ path: `${p}/enabled`, message: "enabled 必须是布尔值" });
    }

    const ownerOpenId = typeof obj.ownerOpenId === "string" ? obj.ownerOpenId.trim() : "";
    if (ownerOpenId && !OPEN_ID_RE.test(ownerOpenId)) {
      issues.push({ path: `${p}/ownerOpenId`, message: "ownerOpenId 格式必须为 ou_..." });
    } else if (enabled === true && !ownerOpenId) {
      issues.push({ path: `${p}/ownerOpenId`, message: "启用飞书机器人前必须填写本人在该应用下的 ownerOpenId（ou_...）" });
    }

    const rawTarget = obj.target;
    let target: LarkBotTarget | null = null;
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      issues.push({ path: `${p}/target`, message: "target 必须是对象（assistant 或 role）" });
    } else {
      const tk = (rawTarget as Record<string, unknown>).kind;
      if (tk === "assistant") {
        target = { kind: "assistant" };
      } else if (tk === "role") {
        const roleId = typeof (rawTarget as Record<string, unknown>).roleId === "string"
          ? String((rawTarget as Record<string, unknown>).roleId).trim()
          : "";
        if (!roleId) issues.push({ path: `${p}/target/roleId`, message: "roleId 不能为空" });
        else target = { kind: "role", roleId };
      } else {
        issues.push({ path: `${p}/target/kind`, message: "target.kind 只能是 assistant 或 role" });
      }
    }
    if (target) {
      const tk = larkTargetKey(target);
      if (seenTargets.has(tk)) {
        issues.push({ path: `${p}/target`, message: `目标 ${tk} 已绑定了另一个飞书机器人` });
      } else {
        seenTargets.add(tk);
      }
    }

    if (id && profile && target && enabled !== null) {
      bots.push({
        id,
        profile,
        ...(appId ? { appId } : {}),
        ...(label ? { label } : {}),
        target,
        ownerOpenId,
        enabled,
      });
    }
  }

  return issues.length ? { ok: false, issues } : { ok: true, bots };
}

/** 从配置中安全读取已配置的飞书机器人列表（坏条目静默跳过，不抛异常）。 */
export function listConfiguredLarkBots(config: Record<string, any> = cfg): LarkBotBinding[] {
  const larkConf = connectorConfig(config, "lark");
  const raw = larkConf?.bots;
  if (!Array.isArray(raw)) return [];
  const out: LarkBotBinding[] = [];
  const seenIds = new Set<string>();
  const seenProfiles = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const profile = typeof item.profile === "string" ? item.profile.trim() : "";
    const ownerOpenId = typeof item.ownerOpenId === "string" ? item.ownerOpenId.trim() : "";
    const enabled = item.enabled === true;
    const appId = typeof item.appId === "string" ? item.appId.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const t = item.target;
    let target: LarkBotTarget | null = null;
    if (t?.kind === "assistant") target = { kind: "assistant" };
    else if (t?.kind === "role" && typeof t.roleId === "string" && t.roleId.trim()) target = { kind: "role", roleId: t.roleId.trim() };
    if (!id || !profile || !target || seenIds.has(id) || seenProfiles.has(profile)) continue;
    if (ownerOpenId && !OPEN_ID_RE.test(ownerOpenId)) continue;
    seenIds.add(id);
    seenProfiles.add(profile);
    out.push({ id, profile, ...(appId ? { appId } : {}), ...(label ? { label } : {}), target, ownerOpenId, enabled });
  }
  return out;
}

/** 已启用的机器人列表（仅返回 enabled=true 且带合法 ownerOpenId 的条目）。 */
export function listEnabledLarkBots(config: Record<string, any> = cfg): LarkBotBinding[] {
  return listConfiguredLarkBots(config).filter((b) => b.enabled && OPEN_ID_RE.test(b.ownerOpenId));
}

/** 解析主助手（TIS.ME）对应的机器人；若未在 bots 中配置主助手且存在旧 notify.larkUserId，兼容回退到默认 profile。 */
export function resolveAssistantLarkBot(config: Record<string, any> = cfg): LarkBotBinding | null {
  const all = listConfiguredLarkBots(config);
  const explicit = all.find((b) => b.target.kind === "assistant");
  if (explicit) {
    return explicit.enabled && OPEN_ID_RE.test(explicit.ownerOpenId) ? explicit : null;
  }
  const legacyOwner = String(config?.notify?.larkUserId || "").trim();
  if (!legacyOwner) return null;
  return {
    id: "default",
    profile: "",
    label: "默认飞书机器人",
    target: { kind: "assistant" },
    ownerOpenId: legacyOwner,
    enabled: true,
  };
}

/** 解析指定角色绑定的已启用机器人（未绑定或已停用返回 null）。 */
export function resolveRoleLarkBot(roleId: string, config: Record<string, any> = cfg): LarkBotBinding | null {
  const rid = roleId.trim();
  if (!rid) return null;
  return listEnabledLarkBots(config).find((b) => b.target.kind === "role" && b.target.roleId === rid) ?? null;
}

/** 解析某个目标对应的全部绑定（包含未启用），供 UI 展示用。 */
export function findLarkBotForTarget(target: LarkBotTarget, config: Record<string, any> = cfg): LarkBotBinding | null {
  const tk = larkTargetKey(target);
  return listConfiguredLarkBots(config).find((b) => larkTargetKey(b.target) === tk) ?? null;
}

/** 按任务选择发审批/拍板卡的机器人：角色有已启用绑定时优先用角色机器人，否则回退主助手 / 默认机器人。 */
export function resolveBotForTask(
  taskId: string,
  config: Record<string, any> = cfg,
  roleIdOfTask?: (id: string) => string | undefined,
): LarkBotBinding | null {
  let roleId = roleIdOfTask?.(taskId);
  if (roleId === undefined && taskId) {
    try {
      const task = loadTasks().find((t) => t.id === taskId);
      roleId = task?.roleId;
    } catch { /* 测试或无 tasks.json 时回退主助手机器人 */ }
  }
  if (roleId) {
    const roleBot = resolveRoleLarkBot(roleId, config);
    if (roleBot) return roleBot;
  }
  return resolveAssistantLarkBot(config);
}

/** 按入站事件（_botId / _profile）解析归属机器人；无标记时按旧单机器人模式回退主助手。 */
export function resolveBotForEvent(payload: any, config: Record<string, any> = cfg): LarkBotBinding | null {
  const botId = typeof payload?._botId === "string" ? payload._botId.trim() : "";
  const profile = typeof payload?._profile === "string" ? payload._profile.trim() : "";
  const all = listConfiguredLarkBots(config);
  if (botId) return all.find((b) => b.id === botId) ?? null;
  if (profile) return all.find((b) => b.profile === profile) ?? null;
  return resolveAssistantLarkBot(config);
}

/** 只读读取 ~/.lark-cli/config.json 中各 app 已授权用户的非敏感 open_id 映射（白名单提取，不读取任何密钥或 token）。 */
export function readLarkCliUserOpenIds(larkConfigPath = join(homedir(), ".lark-cli", "config.json")): Map<string, { openId: string; userName?: string }> {
  const map = new Map<string, { openId: string; userName?: string }>();
  if (!existsSync(larkConfigPath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(larkConfigPath, "utf8"));
    const rawApps = parsed?.apps;
    if (!rawApps || typeof rawApps !== "object") return map;
    const entries: Array<[string, any]> = Array.isArray(rawApps)
      ? rawApps.map((a: any) => [String(a?.appId || a?.app_id || ""), a])
      : Object.entries<any>(rawApps);
    for (const [appId, appObj] of entries) {
      if (!appId) continue;
      const rawUsers = appObj?.users;
      if (!rawUsers || typeof rawUsers !== "object") continue;
      const userList: Array<[string, any]> = Array.isArray(rawUsers)
        ? rawUsers.map((u: any) => ["", u])
        : Object.entries<any>(rawUsers);
      for (const [key, u] of userList) {
        const openId = typeof u?.userOpenId === "string" ? u.userOpenId
          : typeof u?.openId === "string" ? u.openId
          : typeof u?.open_id === "string" ? u.open_id
          : OPEN_ID_RE.test(key) ? key : "";
        if (!OPEN_ID_RE.test(openId)) continue;
        const userName = typeof u?.userName === "string" ? u.userName
          : typeof u?.name === "string" ? u.name : undefined;
        map.set(appId, { openId, ...(userName ? { userName } : {}) });
        break;
      }
    }
  } catch { /* 容错 */ }
  return map;
}

/** 列出本机 lark-cli 已配置的全部 profiles（纯非敏感元数据，绝不返回任何密钥）。 */
export async function listLarkCliProfiles(opts: { larkConfigPath?: string } = {}): Promise<{ cliInstalled: boolean; profiles: LarkCliProfileInfo[]; error?: string }> {
  const r = await botsRun(["lark-cli", "profile", "list"], { timeoutMs: 15_000 });
  if (r.code === 127) {
    return { cliInstalled: false, profiles: [], error: "本机未安装 lark-cli" };
  }
  if (r.code !== 0) {
    return { cliInstalled: true, profiles: [], error: r.stderr.trim().slice(0, 200) || `lark-cli exited ${r.code}` };
  }
  let raw: any[];
  try {
    const parsed = JSON.parse(r.stdout);
    raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.data) ? parsed.data : [];
  } catch {
    return { cliInstalled: true, profiles: [], error: "lark-cli profile list 输出无法解析" };
  }
  const openIds = readLarkCliUserOpenIds(opts.larkConfigPath);
  const profiles: LarkCliProfileInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    const appId = String(item.appId || item.app_id || "").trim();
    if (!name || !appId) continue;
    const brand = item.brand === "lark" ? "lark" : "feishu";
    const userInfo = openIds.get(appId);
    profiles.push({
      name,
      appId,
      brand,
      active: item.active === true || item.effective === true,
      ...(typeof item.user === "string" && item.user ? { user: item.user } : userInfo?.userName ? { user: userInfo.userName } : {}),
      ...(typeof item.tokenStatus === "string" && item.tokenStatus ? { tokenStatus: item.tokenStatus } : {}),
      ...(userInfo?.openId ? { ownerOpenId: userInfo.openId } : {}),
    });
  }
  return { cliInstalled: true, profiles };
}

/** 将用户填写的 App ID + App Secret 安全写入 lark-cli profile（经 stdin 传入，不落盘 Ownward config.json，不改变当前 active profile）。 */
export async function provisionLarkAppCredentials(input: {
  appId: string;
  appSecret: string;
  brand?: "feishu" | "lark";
  profileName?: string;
}): Promise<{ ok: true; profile: string; appId: string; brand: "feishu" | "lark"; updated: boolean } | { ok: false; error: string }> {
  const appId = String(input.appId || "").trim();
  const appSecret = String(input.appSecret || "").trim();
  const brand: "feishu" | "lark" = input.brand === "lark" ? "lark" : "feishu";
  if (!APP_ID_RE.test(appId)) {
    return { ok: false, error: "App ID 格式不正确（应以 cli_ 或 app_ 开头）" };
  }
  if (!appSecret || appSecret.length < 8 || /[\r\n]/.test(appSecret)) {
    return { ok: false, error: "App Secret 不能为空且不能包含换行符" };
  }

  const listed = await listLarkCliProfiles();
  if (!listed.cliInstalled) {
    return { ok: false, error: "本机未安装 lark-cli，无法建立飞书机器人连接" };
  }
  const prevActive = listed.profiles.find((p) => p.active)?.name || "";
  const existingByApp = listed.profiles.find((p) => p.appId === appId);
  const requestedName = String(input.profileName || "").trim();
  const profile = requestedName
    ? sanitizeProfileName(requestedName, appId)
    : existingByApp?.name || sanitizeProfileName("", appId);

  const existingByName = listed.profiles.find((p) => p.name === profile);
  if (existingByName && existingByName.appId !== appId) {
    return { ok: false, error: `lark-cli 中已存在同名 profile「${profile}」（对应 ${existingByName.appId}），请换一个名称` };
  }

  let res: RunResult;
  if (!existingByName) {
    res = await botsRun([
      "lark-cli", "profile", "add",
      "--name", profile,
      "--app-id", appId,
      "--app-secret-stdin",
      "--brand", brand,
    ], { timeoutMs: 25_000, input: `${appSecret}\n` });
  } else {
    res = await botsRun([
      "lark-cli", "config", "init",
      "--name", profile,
      "--app-id", appId,
      "--app-secret-stdin",
      "--brand", brand,
      "--force-init",
    ], { timeoutMs: 25_000, input: `${appSecret}\n` });
    // config init 可能切换 active profile，若原 active 不同则恢复，避免影响用户终端默认 CLI 配置
    if (res.code === 0 && prevActive && prevActive !== profile) {
      await botsRun(["lark-cli", "profile", "use", prevActive], { timeoutMs: 10_000 }).catch(() => {});
    }
  }

  if (res.code !== 0) {
    const rawErr = (res.stderr || res.stdout || "").trim().slice(0, 240);
    return { ok: false, error: rawErr || `lark-cli 写入凭据失败（exit ${res.code}）` };
  }
  return { ok: true, profile, appId, brand, updated: Boolean(existingByName) };
}

/** 探测某个 profile 的凭据连通性与事件/回调订阅就绪度（全只读，不发消息）。 */
export async function probeLarkBotProfile(profile: string): Promise<LarkBotReadiness> {
  const p = profile.trim();
  if (!p) return { ok: false, warnings: [], error: "缺少 profile" };
  const warnings: string[] = [];
  let botName: string | undefined;

  const [infoRes, msgDry, cardDry] = await Promise.all([
    botsRun(["lark-cli", "--profile", p, "api", "GET", "/open-apis/bot/v3/info", "--as", "bot", "--format", "json"], { timeoutMs: 15_000 }),
    botsRun(["lark-cli", "--profile", p, "event", "consume", "im.message.receive_v1", "--as", "bot", "--dry-run"], { timeoutMs: 15_000 }),
    botsRun(["lark-cli", "--profile", p, "event", "consume", "card.action.trigger", "--as", "bot", "--dry-run"], { timeoutMs: 15_000 }),
  ]);

  let infoOk = false;
  if (infoRes.code === 0) {
    try {
      const parsed = JSON.parse(infoRes.stdout);
      if (parsed?.ok !== false && parsed?.code !== 99991663) {
        infoOk = true;
        botName = parsed?.data?.bot?.app_name || parsed?.bot?.app_name || undefined;
      }
    } catch { infoOk = true; }
  }

  const parseDry = (r: RunResult, name: string): boolean => {
    try {
      const parsed = JSON.parse(r.stdout || "{}");
      if (parsed?.status === "ready") return true;
      const blockers = Array.isArray(parsed?.blockers) ? parsed.blockers : [];
      for (const b of blockers) {
        const msg = typeof b === "string" ? b : b?.message || b?.reason || b?.code;
        if (msg) warnings.push(`${name}: ${String(msg).slice(0, 120)}`);
      }
      if (!blockers.length && r.code !== 0) warnings.push(`${name}: 未就绪`);
      return false;
    } catch {
      if (r.code !== 0) warnings.push(`${name}: ${(r.stderr || "探测失败").trim().slice(0, 100)}`);
      return r.code === 0;
    }
  };

  const messageReady = parseDry(msgDry, "私聊事件 im.message.receive_v1");
  const cardReady = parseDry(cardDry, "卡片回调 card.action.trigger");

  if (!infoOk && !messageReady && !cardReady) {
    const errText = (infoRes.stderr || infoRes.stdout || msgDry.stderr || "凭据校验失败").trim().slice(0, 200);
    return { ok: false, botName, messageReady, cardReady, warnings, error: errText };
  }
  return { ok: true, botName, messageReady, cardReady, warnings };
}

/** 通过机器人身份按邮箱或手机号查询本人在该应用下的 open_id（需要应用开通 contact:user.id:readonly）。 */
export async function lookupOwnerOpenIdByContact(
  profile: string,
  input: { email?: string; mobile?: string },
): Promise<{ ok: true; openId: string } | { ok: false; error: string }> {
  const p = profile.trim();
  const email = String(input.email || "").trim();
  const mobile = String(input.mobile || "").trim();
  if (!p) return { ok: false, error: "请先选择或填写飞书机器人" };
  if (!email && !mobile) return { ok: false, error: "请填写邮箱或手机号" };
  const payload = {
    ...(email ? { emails: [email] } : {}),
    ...(mobile ? { mobiles: [mobile] } : {}),
  };
  const r = await botsRun([
    "lark-cli", "--profile", p,
    "api", "POST", "/open-apis/contact/v3/users/batch_get_id",
    "--as", "bot",
    "--params", JSON.stringify({ user_id_type: "open_id" }),
    "--data", JSON.stringify(payload),
    "--format", "json",
  ], { timeoutMs: 20_000 });

  let parsed: any = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* ignore */ }
  if (r.code !== 0 || parsed?.ok === false) {
    const msg = String(parsed?.error?.message || parsed?.msg || r.stderr || "").trim();
    if (/permission|scope|99991672|forbidden/i.test(msg)) {
      return { ok: false, error: "该应用未开通 contact:user.id:readonly 权限；建议改用「发配对码自动获取」" };
    }
    return { ok: false, error: msg.slice(0, 200) || "查询 OpenID 失败" };
  }
  const list = parsed?.data?.user_list || parsed?.user_list || [];
  const found = list.find((u: any) => typeof u?.user_id === "string" && OPEN_ID_RE.test(u.user_id));
  if (!found) {
    return { ok: false, error: "未查到对应用户的 OpenID（请确认邮箱/手机号与飞书账号一致，或使用配对码获取）" };
  }
  return { ok: true, openId: found.user_id };
}

// ---- 1 键配对码：用户向新机器人发一条一次性验证码，免权限自动捕获该应用隔离的 ownerOpenId ----
interface InternalPairingSession {
  pairId: string;
  profile: string;
  targetLabel: string;
  code: string;
  status: "waiting" | "matched" | "expired" | "error";
  ownerOpenId?: string;
  error?: string;
  expiresAtMs: number;
  stop?: () => void;
}

const PAIRING_TTL_MS = 180_000;
const PAIR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const pairings = new Map<string, InternalPairingSession>();

function generatePairCode(): string {
  const bytes = randomBytes(6);
  let out = "OWN-";
  for (let i = 0; i < 6; i++) out += PAIR_ALPHABET[bytes[i]! % PAIR_ALPHABET.length];
  return out;
}

function prunePairings(now = Date.now()) {
  for (const [id, s] of pairings) {
    if (s.status === "waiting" && now >= s.expiresAtMs) {
      s.status = "expired";
      s.stop?.();
      s.stop = undefined;
    }
    if (now - s.expiresAtMs > 10 * 60_000) {
      s.stop?.();
      pairings.delete(id);
    }
  }
}

function extractTextForPairing(content: unknown): string {
  const raw = typeof content === "string" ? content : "";
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.text === "string") return j.text.trim();
    const body = Array.isArray(j?.content) ? j.content : Array.isArray(j?.zh_cn?.content) ? j.zh_cn.content : null;
    if (body) {
      return body.map((line: any) => (Array.isArray(line) ? line.map((el: any) => el?.text || "").join("") : "")).join("\n").trim();
    }
  } catch { /* plain text */ }
  return raw.trim();
}

function extractOpenIdFromEvent(p: any): string {
  return String(
    p?.sender_open_id
      || (typeof p?.sender_id === "string" ? p.sender_id : "")
      || p?.sender?.sender_id?.open_id
      || p?.event?.sender?.sender_id?.open_id
      || "",
  ).trim();
}

/** 被实时消费者（src/sources/lark.ts）或临时配对监听器调用：命中一次性配对码则返回 true（消费掉不转发给角色/主助手）。 */
export function consumePairingMessage(payload: any, profileHint?: string): boolean {
  prunePairings();
  const chatType = payload?.chat_type || payload?.event?.message?.chat_type;
  if (chatType && chatType !== "p2p") return false;
  const content = payload?.content ?? payload?.event?.message?.content;
  const text = extractTextForPairing(content).toUpperCase();
  if (!text) return false;
  const openId = extractOpenIdFromEvent(payload);
  if (!OPEN_ID_RE.test(openId)) return false;
  const profile = String(profileHint || payload?._profile || "").trim();

  for (const s of pairings.values()) {
    if (s.status !== "waiting") continue;
    if (profile && s.profile !== profile) continue;
    if (!text.includes(s.code)) continue;
    s.status = "matched";
    s.ownerOpenId = openId;
    s.stop?.();
    s.stop = undefined;
    const messageId = String(payload?.message_id || payload?.event?.message?.message_id || "");
    const chatId = String(payload?.chat_id || payload?.event?.message?.chat_id || "");
    const confirmText = `✅ 配对成功！已识别你的飞书 OpenID（${openId}），即将绑定到「${s.targetLabel}」。`;
    if (messageId || chatId) {
      const args = messageId
        ? ["lark-cli", "--profile", s.profile, "im", "+messages-reply", "--as", "bot", "--message-id", messageId, "--text", confirmText, "--format", "json"]
        : ["lark-cli", "--profile", s.profile, "im", "+messages-send", "--as", "bot", "--chat-id", chatId, "--text", confirmText, "--format", "json"];
      void botsRun(args, { timeoutMs: 15_000 }).catch(() => {});
    }
    log(`lark pairing matched: profile=${s.profile} openId=${openId}`);
    return true;
  }
  return false;
}

function toPublicPairing(s: InternalPairingSession): LarkPairingStatus {
  return {
    pairId: s.pairId,
    profile: s.profile,
    code: s.code,
    status: s.status,
    ...(s.ownerOpenId ? { ownerOpenId: s.ownerOpenId } : {}),
    ...(s.error ? { error: s.error } : {}),
    expiresAt: new Date(s.expiresAtMs).toISOString(),
  };
}

/** 启动 3 分钟一次性配对会话，同时起一个有界 lark-cli 事件监听确保未启用 connector 时也能捕获配对码。 */
export function startBotPairing(profile: string, targetLabel: string, opts: { spawnListener?: boolean } = {}): LarkPairingStatus {
  prunePairings();
  const p = profile.trim();
  // 同一个 profile 只保留一个等待中的配对会话
  for (const [id, old] of pairings) {
    if (old.profile === p && old.status === "waiting") {
      old.stop?.();
      pairings.delete(id);
    }
  }
  const pairId = randomBytes(6).toString("hex");
  const code = generatePairCode();
  const session: InternalPairingSession = {
    pairId,
    profile: p,
    targetLabel: targetLabel.trim() || "Ownward",
    code,
    status: "waiting",
    expiresAtMs: Date.now() + PAIRING_TTL_MS,
  };
  pairings.set(pairId, session);

  if (opts.spawnListener !== false && !process.env.OWNWARD_TEST) {
    try {
      const proc = Bun.spawn([
        "lark-cli", "--profile", p,
        "event", "consume", "im.message.receive_v1", "--as", "bot", "--timeout", "180s", "--quiet",
      ], { stdout: "pipe", stderr: "pipe", stdin: "pipe" });
      const timer = setTimeout(() => {
        if (session.status === "waiting") session.status = "expired";
        try { proc.stdin.end(); } catch {}
        try { proc.kill("SIGTERM"); } catch {}
      }, PAIRING_TTL_MS);
      (timer as any).unref?.();
      session.stop = () => {
        clearTimeout(timer);
        try { proc.stdin.end(); } catch {}
        try { proc.kill("SIGTERM"); } catch {}
      };
      void (async () => {
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        try {
          while (session.status === "waiting") {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              try {
                const parsed = JSON.parse(line);
                if (consumePairingMessage(parsed, p)) return;
              } catch { /* ignore non-json line */ }
            }
          }
        } catch { /* closed */ } finally {
          try { reader.releaseLock(); } catch {}
        }
      })();
      void proc.exited.then(async (exitCode) => {
        clearTimeout(timer);
        const errText = await new Response(proc.stderr).text().catch(() => "");
        if (session.status === "waiting") {
          if (exitCode !== 0) {
            session.status = "error";
            session.error = errText.trim().slice(0, 200) || `监听配对消息失败（exit ${exitCode}）`;
          } else {
            session.status = "expired";
          }
        }
      });
    } catch (e) {
      session.status = "error";
      session.error = e instanceof Error ? e.message : String(e);
    }
  }
  return toPublicPairing(session);
}

export function getBotPairing(pairId: string): LarkPairingStatus | null {
  prunePairings();
  const s = pairings.get(pairId);
  return s ? toPublicPairing(s) : null;
}

export function cancelBotPairing(pairId: string): void {
  const s = pairings.get(pairId);
  if (!s) return;
  s.stop?.();
  pairings.delete(pairId);
}

export function resetPairingsForTest(): void {
  for (const s of pairings.values()) s.stop?.();
  pairings.clear();
}
