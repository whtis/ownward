// 飞书（user 身份会话列表、消息收发与文档摘要解析）路由（挂载于 workbench.ts）。
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { openAction, resolveAction } from "../actions.ts";
import { chatMeta, hideReadChats, isChatHidden, markRead, setChatDeleted, touchChat } from "../lark-state.ts";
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

export async function routeLark(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/lark/")) return null;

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
