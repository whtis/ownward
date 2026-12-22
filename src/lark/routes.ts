// 飞书（user 身份会话列表、消息收发与文档摘要解析）路由（挂载于 workbench.ts）。
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { openAction, resolveAction } from "../actions.ts";
import { applyConfigPatches, defaultConfigFiles, loadSettings, type SettingsPatch } from "../config/index.ts";
import { connectorDiagnostics, restartConnectorIfRunning } from "../connectors.ts";
import {
  cancelBotPairing,
  getBotPairing,
  larkTargetKey,
  listConfiguredLarkBots,
  listLarkCliProfiles,
  lookupOwnerOpenIdByContact,
  probeLarkBotProfile,
  provisionLarkAppCredentials,
  sanitizeBotId,
  startBotPairing,
  validateLarkBotBindings,
  type LarkBotBinding,
  type LarkBotTarget,
} from "../lark-bots.ts";
import { sendPingCard } from "../lark-cards.ts";
import { chatMeta, hideReadChats, isChatHidden, markRead, setChatDeleted, touchChat } from "../lark-state.ts";
import { getRole } from "../roles.ts";
import { DATA, cfg, log, run } from "../util.ts";
import { json } from "../workbench.ts";

async function lark(args: string[]): Promise<any> {
  const r = await run(["lark-cli", ...args, "--format", "json"], { timeoutMs: 30_000 });
  let parsed: any = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* not json */ }
  if (parsed?.ok === false || r.code !== 0) {
    const m = parsed?.error?.message || r.stderr.slice(0, 200) || "lark-cli error";
    if (/access denied|user_unauthorized/i.test(m)) {
      throw new Error("飞书拒绝了该操作（外部租户会话通常不允许 API 代发；内部会话正常）");
    }
    throw new Error(m.slice(0, 200));
  }
  return parsed?.data ?? parsed;
}

/** lark-cli 已把 content 渲染成可读文本；清洗掉客户端渲染不了的伪标记 */
function larkText(msg: any): string {
  const c = msg.content;
  let text: string;
  if (typeof c === "string") {
    try {
      const parsed = JSON.parse(c);
      text = parsed?.text ? String(parsed.text) : c;
    } catch { text = c; }
  } else {
    return `[${msg.msg_type || "消息"}]`;
  }
  return text
    .replace(/!\[Image\]\([^)]*\)/g, "[图片]")
    .replace(/\(img_key:[^)]*\)/g, "")
    .replace(/<card title="([^"]*)"[^>]*>/g, "【卡片】$1\n")
    .replace(/<\/?(p|div|br)[^>]*>/g, "\n")
    .replace(/<\/?[a-z][^>]*>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .slice(0, 2000);
}

// 会话原始列表缓存：每次拉取要派生两个 lark-cli 进程（~1s），60s TTL + 过期先回旧值后台刷新（single-flight）
let chatsCache: { at: number; p2p: any; groups: any } | null = null;
let chatsPromise: Promise<{ at: number; p2p: any; groups: any }> | null = null;

function fetchChatLists() {
  if (!chatsPromise) {
    chatsPromise = (async () => {
      const [p2p, groups] = await Promise.all([
        lark(["im", "+chat-list", "--as", "user", "--types", "p2p"]),
        lark(["im", "+chat-list", "--as", "user"]),
      ]);
      chatsCache = { at: Date.now(), p2p, groups };
      return chatsCache;
    })().finally(() => { chatsPromise = null; });
  }
  return chatsPromise;
}

async function rawChatLists(): Promise<{ p2p: any; groups: any }> {
  if (!chatsCache) return fetchChatLists();
  if (Date.now() - chatsCache.at > 60_000) fetchChatLists().catch(() => {});
  return chatsCache;
}

const docCache = new Map<string, any>();
const NAMES_FILE = join(DATA, "lark-names.json");
let nameCache: Map<string, string> | null = null;

function loadNames(): Map<string, string> {
  if (!nameCache) {
    try { nameCache = new Map(Object.entries(JSON.parse(readFileSync(NAMES_FILE, "utf8")))); }
    catch { nameCache = new Map(); }
  }
  return nameCache;
}

async function resolveNames(ids: string[]): Promise<Map<string, string>> {
  const cache = loadNames();
  const missing = [...new Set(ids)].filter((id) => id?.startsWith("ou_") && !cache.has(id));
  if (!missing.length) return cache;
  try {
    const data = await lark(["contact", "+search-user", "--as", "user", "--user-ids", missing.join(",")]);
    const found = new Map((data.users || []).map((u: any) => [u.open_id, u.localized_name || u.name || ""]));
    for (const id of missing) cache.set(id, (found.get(id) as string) || "");
    writeFileSync(NAMES_FILE, JSON.stringify(Object.fromEntries(cache), null, 2));
  } catch { /* 本轮解析失败，下次再试 */ }
  return cache;
}

function parseTarget(raw: any): LarkBotTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.kind === "assistant") return { kind: "assistant" };
  if (raw.kind === "role" && typeof raw.roleId === "string" && raw.roleId.trim()) {
    return { kind: "role", roleId: raw.roleId.trim() };
  }
  return null;
}

async function resolveProfileInput(body: any): Promise<{ ok: true; profile: string; appId?: string } | { ok: false; msg: string; status: number }> {
  const mode = body?.mode === "credentials" || (body?.appId && body?.appSecret) ? "credentials" : "profile";
  if (mode === "credentials") {
    const prov = await provisionLarkAppCredentials({
      appId: String(body?.appId || ""),
      appSecret: String(body?.appSecret || ""),
      brand: body?.brand === "lark" ? "lark" : "feishu",
      profileName: typeof body?.profileName === "string" ? body.profileName : undefined,
    });
    if ("error" in prov) return { ok: false, msg: prov.error, status: 400 };
    return { ok: true, profile: prov.profile, appId: prov.appId };
  }
  const profile = String(body?.profile || "").trim();
  if (!profile) return { ok: false, msg: "请选择 lark-cli profile 或填写 App ID 与 App Secret", status: 400 };
  const appId = typeof body?.appId === "string" ? body.appId.trim() : undefined;
  return { ok: true, profile, ...(appId ? { appId } : {}) };
}

async function broadcastLarkConfigState() {
  try {
    const { broadcastState } = await import("../server.ts");
    broadcastState();
  } catch { /* test env */ }
}

export async function routeLark(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/lark/")) return null;

  if (req.method === "GET" && p === "/api/lark/bots") {
    const [listed, diags] = await Promise.all([
      listLarkCliProfiles(),
      connectorDiagnostics().catch(() => []),
    ]);
    const larkDiag = diags.find((d: any) => d.id === "lark") ?? null;
    const bots = listConfiguredLarkBots();
    return json({
      ok: true,
      enabled: cfg.connectors?.lark?.enabled === true,
      inboxSync: cfg.connectors?.lark?.inboxSync === true,
      notifyLark: cfg.notify?.lark !== false,
      assistantLarkEnabled: cfg.assistant?.lark?.enabled === true,
      staging: cfg.prerelease?.enabled === true,
      cliInstalled: listed.cliInstalled,
      ...(listed.error ? { cliError: listed.error } : {}),
      profiles: listed.profiles,
      bots,
      connector: larkDiag,
    });
  }

  if (req.method === "POST" && p === "/api/lark/bots/bind") {
    try {
      const body = await req.json() as any;
      const target = parseTarget(body?.target);
      if (!target) return json({ ok: false, msg: "缺少有效的绑定目标（主助手或角色）" }, 400);
      if (target.kind === "role") {
        const role = getRole(target.roleId);
        if (!role) return json({ ok: false, msg: `角色不存在：${target.roleId}` }, 404);
      }

      const resolved = await resolveProfileInput(body);
      if ("msg" in resolved) return json({ ok: false, msg: resolved.msg }, resolved.status);

      const listed = await listLarkCliProfiles();
      const profInfo = listed.profiles.find((item) => item.name === resolved.profile);
      const appId = resolved.appId || profInfo?.appId || undefined;
      let ownerOpenId = String(body?.ownerOpenId || "").trim();
      if (!ownerOpenId && profInfo?.ownerOpenId) ownerOpenId = profInfo.ownerOpenId;
      if (!ownerOpenId && target.kind === "assistant" && profInfo?.active && typeof cfg.notify?.larkUserId === "string") {
        ownerOpenId = cfg.notify.larkUserId.trim();
      }

      const staging = cfg.prerelease?.enabled === true;
      const wantEnabled = body?.enabled === false ? false : (!staging && Boolean(ownerOpenId));
      if (body?.enabled === true && !ownerOpenId) {
        return json({ ok: false, msg: "启用飞书机器人前需要本人在该应用下的 OpenID（ou_...），请填写或使用「发配对码自动获取」" }, 400);
      }

      const existing = listConfiguredLarkBots();
      const targetKey = larkTargetKey(target);
      const prevForTarget = existing.find((b) => larkTargetKey(b.target) === targetKey);
      const seed = typeof body?.id === "string" && body.id.trim()
        ? body.id.trim()
        : prevForTarget?.id || (target.kind === "assistant" ? "assistant" : `role-${target.roleId}`);
      const id = sanitizeBotId(seed);
      const label = String(body?.label || "").trim().slice(0, 64) || profInfo?.name || resolved.profile;

      const nextBot: LarkBotBinding = {
        id,
        profile: resolved.profile,
        ...(appId ? { appId } : {}),
        label,
        target,
        ownerOpenId,
        enabled: wantEnabled,
      };
      const nextList = [
        ...existing.filter((b) => b.id !== id && larkTargetKey(b.target) !== targetKey),
        nextBot,
      ];
      const checked = validateLarkBotBindings(nextList);
      if ("issues" in checked) {
        return json({ ok: false, msg: checked.issues[0]?.message || "绑定配置校验失败", issues: checked.issues }, 422);
      }

      const files = defaultConfigFiles();
      const { snapshot } = loadSettings(files);
      const patches: SettingsPatch[] = [
        { op: "set", path: "/connectors/lark/bots", value: checked.bots },
      ];
      if (wantEnabled && !staging) {
        patches.push({ op: "set", path: "/connectors/lark/enabled", value: true });
        if (target.kind === "assistant") {
          patches.push({ op: "set", path: "/assistant/lark/enabled", value: true });
          if (ownerOpenId) patches.push({ op: "set", path: "/notify/larkUserId", value: ownerOpenId });
        }
        if (cfg.notify?.lark !== true) {
          patches.push({ op: "set", path: "/notify/lark", value: true });
        }
      }
      applyConfigPatches({ sourceDigest: snapshot.sourceDigest, patches }, files);
      await restartConnectorIfRunning("lark");
      await broadcastLarkConfigState();

      const readiness = body?.skipProbe === true ? undefined : await probeLarkBotProfile(resolved.profile);
      return json({
        ok: true,
        bot: nextBot,
        bots: checked.bots,
        ...(readiness ? { readiness } : {}),
        msg: wantEnabled ? `已绑定并启用飞书机器人「${label}」` : `已保存飞书机器人「${label}」（未启用）`,
      });
    } catch (e: any) {
      const status = typeof e?.status === "number" ? e.status : 400;
      return json({ ok: false, msg: String(e?.message || e) }, status);
    }
  }

  if (req.method === "POST" && p === "/api/lark/bots/unbind") {
    try {
      const body = await req.json() as any;
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      const target = parseTarget(body?.target);
      if (!id && !target) return json({ ok: false, msg: "缺少 id 或 target" }, 400);
      const existing = listConfiguredLarkBots();
      const tk = target ? larkTargetKey(target) : "";
      const nextList = existing.filter((b) => (id ? b.id !== id : true) && (tk ? larkTargetKey(b.target) !== tk : true));
      const files = defaultConfigFiles();
      const { snapshot } = loadSettings(files);
      applyConfigPatches({
        sourceDigest: snapshot.sourceDigest,
        patches: [{ op: "set", path: "/connectors/lark/bots", value: nextList }],
      }, files);
      await restartConnectorIfRunning("lark");
      await broadcastLarkConfigState();
      return json({ ok: true, bots: nextList, msg: "已解除绑定" });
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, typeof e?.status === "number" ? e.status : 400);
    }
  }

  if (req.method === "POST" && p === "/api/lark/bots/toggle") {
    try {
      const body = await req.json() as any;
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      const enabled = body?.enabled === true;
      if (!id) return json({ ok: false, msg: "缺少机器人 id" }, 400);
      const existing = listConfiguredLarkBots();
      const found = existing.find((b) => b.id === id);
      if (!found) return json({ ok: false, msg: "未找到该机器人绑定" }, 404);
      if (enabled && cfg.prerelease?.enabled === true) {
        return json({ ok: false, msg: "预发布模式下不允许启用飞书外发与长连接" }, 400);
      }
      const nextList = existing.map((b) => (b.id === id ? { ...b, enabled } : b));
      const checked = validateLarkBotBindings(nextList);
      if ("issues" in checked) return json({ ok: false, msg: checked.issues[0]?.message || "校验失败" }, 422);
      const files = defaultConfigFiles();
      const { snapshot } = loadSettings(files);
      const patches: SettingsPatch[] = [{ op: "set", path: "/connectors/lark/bots", value: checked.bots }];
      if (enabled) patches.push({ op: "set", path: "/connectors/lark/enabled", value: true });
      applyConfigPatches({ sourceDigest: snapshot.sourceDigest, patches }, files);
      await restartConnectorIfRunning("lark");
      await broadcastLarkConfigState();
      return json({ ok: true, bots: checked.bots, msg: enabled ? "已启用" : "已停用" });
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, typeof e?.status === "number" ? e.status : 400);
    }
  }

  if (req.method === "POST" && p === "/api/lark/bots/probe") {
    try {
      const body = await req.json() as any;
      const resolved = await resolveProfileInput(body);
      if ("msg" in resolved) return json({ ok: false, msg: resolved.msg }, resolved.status);
      const [listed, readiness] = await Promise.all([
        listLarkCliProfiles(),
        probeLarkBotProfile(resolved.profile),
      ]);
      const profInfo = listed.profiles.find((item) => item.name === resolved.profile);
      return json({
        ok: readiness.ok,
        profile: resolved.profile,
        appId: resolved.appId || profInfo?.appId || "",
        ownerOpenId: profInfo?.ownerOpenId || "",
        readiness,
        msg: readiness.ok ? "凭据校验通过" : (readiness.error || "凭据校验未通过"),
      }, readiness.ok ? 200 : 400);
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, 400);
    }
  }

  if (req.method === "POST" && p === "/api/lark/bots/lookup-owner") {
    try {
      const body = await req.json() as any;
      const resolved = await resolveProfileInput(body);
      if ("msg" in resolved) return json({ ok: false, msg: resolved.msg }, resolved.status);
      const found = await lookupOwnerOpenIdByContact(resolved.profile, {
        email: typeof body?.email === "string" ? body.email : undefined,
        mobile: typeof body?.mobile === "string" ? body.mobile : undefined,
      });
      if ("error" in found) return json({ ok: false, msg: found.error, profile: resolved.profile }, 400);
      return json({ ok: true, openId: found.openId, profile: resolved.profile, msg: "已查到 OpenID" });
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, 400);
    }
  }

  if (req.method === "POST" && p === "/api/lark/bots/pair/start") {
    try {
      const body = await req.json() as any;
      const resolved = await resolveProfileInput(body);
      if ("msg" in resolved) return json({ ok: false, msg: resolved.msg }, resolved.status);
      const targetLabel = String(body?.targetLabel || "Ownward").trim().slice(0, 64);
      const session = startBotPairing(resolved.profile, targetLabel);
      return json({ ok: true, ...session, appId: resolved.appId || "" });
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, 400);
    }
  }

  if (req.method === "GET" && p === "/api/lark/bots/pair/status") {
    const pairId = url.searchParams.get("pairId") || "";
    if (!pairId) return json({ ok: false, msg: "缺 pairId" }, 400);
    const status = getBotPairing(pairId);
    if (!status) return json({ ok: false, msg: "配对会话不存在或已过期" }, 404);
    return json({ ok: true, ...status });
  }

  if (req.method === "POST" && p === "/api/lark/bots/pair/cancel") {
    const body = await req.json().catch(() => ({})) as any;
    if (typeof body?.pairId === "string" && body.pairId) cancelBotPairing(body.pairId);
    return json({ ok: true });
  }

  if (req.method === "POST" && p === "/api/lark/bots/test") {
    try {
      const body = await req.json() as any;
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      const bound = id ? listConfiguredLarkBots().find((b) => b.id === id) : null;
      const profile = bound?.profile ?? String(body?.profile || "").trim();
      const ownerOpenId = bound?.ownerOpenId ?? String(body?.ownerOpenId || "").trim();
      const label = bound?.label ?? String(body?.label || profile || "飞书机器人").trim();
      if (!ownerOpenId) return json({ ok: false, msg: "缺少接收人 OpenID（ou_...）" }, 400);
      const res = await sendPingCard({ profile, ownerOpenId, botLabel: label });
      if (!res.ok) return json({ ok: false, msg: res.error || (res.skipped ? "预发布模式下已跳过外发" : "发送测试卡失败") }, 400);
      return json({ ok: true, messageId: res.messageId, msg: "测试卡已发到飞书，请点击卡片上的按钮验证回调" });
    } catch (e: any) {
      return json({ ok: false, msg: String(e?.message || e) }, 400);
    }
  }

  if (p === "/api/lark/chats") {
    try {
      const raw = await rawChatLists();
      const meta = chatMeta();
      const mapChats = (data: any) => (data.chats || data.items || []).map((c: any) => {
        const m = meta[c.chat_id];
        return {
          chat_id: c.chat_id, name: c.name || "(无名会话)", mode: c.chat_mode,
          target_type: c.p2p_target_type || "group",
          last_text: m?.last_text || "", last_ts: m?.last_ts || 0,
          last_sender: m?.last_sender || "", unread: m?.unread || 0,
          deleted: m?.deleted || false,
        };
      });
      let all = [...mapChats(raw.p2p).filter((c: any) => c.target_type !== "bot"), ...mapChats(raw.groups)];
      if (url.searchParams.get("all") !== "1") all = all.filter((c: any) => !isChatHidden(meta[c.chat_id]));
      all.sort((a: any, b: any) => b.last_ts - a.last_ts || (a.mode === "p2p" ? -1 : 1));
      return json(all);
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/hide-read") {
    return json({ ok: true, msg: `已清除 ${hideReadChats()} 个会话（来新消息会自动回来）` });
  }
  if (req.method === "POST" && p === "/api/lark/chat-delete") {
    const body = await req.json() as { chat_id?: string; restore?: string };
    if (!body.chat_id) return json({ ok: false, msg: "缺 chat_id" }, 400);
    const restore = body.restore === "1";
    setChatDeleted(body.chat_id, !restore);
    return json({ ok: true, msg: restore ? "已恢复" : "已删除（来新消息会浮现，读完自动消失）" });
  }
  if (p === "/api/lark/messages") {
    const chatId = url.searchParams.get("chat_id");
    if (!chatId) return json({ ok: false, msg: "缺 chat_id" }, 400);
    try {
      const data = await lark(["im", "+chat-messages-list", "--as", "user", "--chat-id", chatId]);
      if (url.searchParams.get("peek") !== "1") markRead(chatId);
      const msgs = (data.messages || data.items || []).reverse();
      const names = await resolveNames(msgs.map((m: any) => m.sender?.id));
      const items = msgs.map((m: any) => ({
        id: m.message_id,
        sender: names.get(m.sender?.id) || m.sender?.id || "?",
        ts: m.create_time || "",
        text: larkText(m),
        mine: m.sender?.id === cfg.notify.larkUserId,
      }));
      return json(items);
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/send") {
    const body = await req.json() as { chat_id: string; text: string };
    if (!body.chat_id || !body.text) return json({ ok: false, msg: "缺参数" }, 400);
    try {
      await lark(["im", "+messages-send", "--as", "user", "--chat-id", body.chat_id, "--text", body.text]);
      touchChat(body.chat_id, { text: body.text, ts: Date.now(), sender: "我", incrementUnread: false });
      markRead(body.chat_id);
      resolveAction(`lark:${body.chat_id}`, "replied");
      log(`workbench: lark reply sent to ${body.chat_id}`);
      return json({ ok: true, msg: "已发送" });
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }
  if (p === "/api/lark/doc") {
    const docUrl = url.searchParams.get("url") || "";
    if (!/^https?:\/\/[^/]*(feishu\.cn|larksuite\.com)(\/|$)/.test(docUrl)) return json({ ok: false, msg: "不是飞书文档链接" }, 400);
    const cached = docCache.get(docUrl);
    if (cached) return json(cached);
    try {
      const r = await run(["lark-cli", "docs", "+fetch", "--doc", docUrl], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(r.stderr.slice(0, 150) || "拉取失败");
      const text = r.stdout.replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, " ").trim();
      const title = r.stdout.match(/<title>([^<]+)<\/title>/)?.[1] || text.slice(0, 40) || "飞书文档";
      const out = { ok: true, title, excerpt: text.slice(0, 400) };
      docCache.set(docUrl, out);
      return json(out);
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/doc/save") {
    const body = await req.json() as { url: string; title: string };
    openAction({
      id: `larkdoc:${body.url.slice(-24)}`, kind: "follow_up", source: "lark",
      title: `看文档：${(body.title || "飞书文档").slice(0, 50)}`,
      reason: "从飞书消息收藏", ref: { url: body.url },
    });
    return json({ ok: true, msg: "已收藏到收件箱" });
  }
  return null;
}
