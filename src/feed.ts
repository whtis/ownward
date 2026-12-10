// 通知/日志统一 feed：dashboard 的数据源，data/feed.jsonl 一行一条。
import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from "fs";
import { join } from "path";
import { DATA, ensureDir } from "./util.ts";

export interface FeedEntry {
  id?: string;
  ts: string;
  kind: "notify" | "log";
  source: string;          // lark | github | gmail | stock | dispatch | heartbeat | system | shift | room | assistant
  text: string;
  detail?: string;
  channels?: string[];     // 实际送达的通道: macos / lark
  link?: string;           // 可点开的 URL（工作台或外部链接）
  route?: string;          // 站内相对路由（/?tab=work&item=...），跨端统一跳转
  taskId?: string;         // 目标任务 ID
  sessionId?: string;      // 目标会话 ID
  threadId?: string;       // 目标主助手事项卡片 ID（item=as:<threadId>）
  roomId?: string;         // 目标协作室 ID（item=room:<roomId>）
  decisionId?: string;     // 目标待审批 / 拍板 Decision ID
  /** 仅当通知策略判定需走 macOS 原生横幅且存在在线桌面 App SSE 订阅时置 true，供 Ownward.app 发 UNUserNotificationCenter */
  desktopNotify?: boolean;
  /** 多台 Mac 同时在线时的定向通知目标 clientId 列表；缺省或空表示广播给全部在线桌面端 */
  notifyTargetClientIds?: string[];
  chat_id?: string;        // lark 会话引用
  mail_id?: string;        // gmail 邮件引用
}

const FEED = join(DATA, "feed.jsonl");

export function appendFeed(entry: FeedEntry) {
  ensureDir(DATA);
  appendFileSync(FEED, JSON.stringify(entry) + "\n");
}

export function readFeed(limit = 100): FeedEntry[] {
  if (!existsSync(FEED)) return [];
  // 从文件尾反向按块读，直到凑够 limit 行或到 2MB 上限——固定窗口会悄悄少给
  const size = statSync(FEED).size;
  const fd = openSync(FEED, "r");
  try {
    let text = "";
    let pos = size;
    const CHUNK = 256 * 1024;
    while (pos > 0 && text.length < 2 * 1024 * 1024) {
      const readLen = Math.min(CHUNK, pos);
      pos -= readLen;
      const buf = Buffer.alloc(readLen);
      readSync(fd, buf, 0, readLen, pos);
      text = buf.toString("utf8") + text;
      if ((text.match(/\n/g) || []).length > limit) break;
    }
    if (pos > 0) text = text.slice(text.indexOf("\n") + 1); // 丢弃可能被截断的首行
    const lines = text.split("\n").filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean) as FeedEntry[];
  } finally {
    closeSync(fd);
  }
}

export const FEED_FILE = FEED;
