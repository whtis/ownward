// 来源页的请求：都是旧 web 已在用的接口（src/workbench.ts），形状以服务端代码为准。
// GET 失败抛 ApiError（界面照实说是「连不上」还是「被拒」），POST 一律 postResult（不吞成成功，规则 9）。
import { getJSON, postResult } from "../api.ts";
import type { ActionLite, FeedEntry, LarkChat, LarkDigest, LarkMsg, MailDetail, MailItem, Meeting, StageArtifact } from "./types.ts";

type Fail = { ok: false; msg?: string };
const enc = encodeURIComponent;

/** 数组接口在源没开 / 出错时回 { ok:false, msg }：折成异常，界面统一按错误说 */
async function list<T>(path: string): Promise<T[]> {
  const r = await getJSON<T[] | Fail>(path);
  if (Array.isArray(r)) return r;
  throw new Error((r as Fail)?.msg || "接口返回的不是列表");
}

export const larkChats = () => list<LarkChat>("/api/lark/chats");
export const larkMessages = (chatId: string) => list<LarkMsg>(`/api/lark/messages?chat_id=${enc(chatId)}`);
export const larkSend = (chatId: string, text: string) => postResult<{ msg?: string }>("/api/lark/send", { chat_id: chatId, text });
export const larkHideRead = () => postResult<{ msg?: string }>("/api/lark/hide-read", {});
export const larkDelete = (chatId: string) => postResult<{ msg?: string }>("/api/lark/chat-delete", { chat_id: chatId });
export const larkDigest = () => getJSON<LarkDigest>("/api/lark/digest");
export const larkDigestToggle = (date: string, id: string, selected: boolean) => postResult<{ msg?: string }>("/api/lark/digest/toggle", { date, id, selected });
export const larkDigestAll = (date: string, selected: boolean) => postResult<{ msg?: string }>("/api/lark/digest/select-all", { date, selected });
export const larkDigestPull = () => postResult<{ msg?: string; count?: number; date?: string }>("/api/lark/digest/pull?today=1", {});
export const larkDoc = (url: string) => getJSON<{ ok: boolean; title?: string; excerpt?: string; msg?: string }>(`/api/lark/doc?url=${enc(url)}`);
export const larkDocSave = (url: string, title: string) => postResult<{ msg?: string }>("/api/lark/doc/save", { url, title });
export const todayMeetings = () => list<Meeting>("/api/calendar/today");

export const mailAccounts = () => list<string>("/api/gmail/accounts");
export const mailInbox = (account: string) => list<MailItem>(`/api/gmail/inbox?account=${enc(account)}`);
export const mailSearch = (q: string, account: string) => list<MailItem>(`/api/gmail/search?q=${enc(q)}&account=${enc(account)}`);
export const mailMessage = (id: string, account: string) => getJSON<MailDetail>(`/api/gmail/message?id=${enc(id)}&account=${enc(account)}`);
export const mailAct = (id: string, action: "archive" | "read" | "unread" | "star" | "unstar", account?: string) => postResult<{ msg?: string }>("/api/gmail/act", { id, action, account: account || undefined });
export const mailReply = (id: string, text: string, account?: string) => postResult<{ msg?: string }>("/api/gmail/reply", { id, text, account: account || undefined });
export const mailCompose = (to: string, subject: string, text: string, account?: string) => postResult<{ msg?: string }>("/api/gmail/compose", { to, subject, text, account: account || undefined });

export const actionsList = () => list<ActionLite>("/api/actions");
export const stageArtifact = (id: string) => getJSON<StageArtifact>(`/api/actions/stage?id=${enc(id)}`);
export const stageRun = (id: string) => postResult<{ msg?: string }>("/api/actions/stage/run", { id });
export const stageFeedback = (id: string, outcome: "sent_as_is" | "edited" | "discarded") => postResult("/api/actions/stage/feedback", { id, outcome });
export const actionResolve = (id: string) => postResult<{ msg?: string }>("/api/actions/state", { id, state: "resolved" });

// /api/feed 回的是文件顺序（旧的在前），界面要新的在前（同旧 web S.feed = feed.reverse()）
export const feedPage = (limit = 200) => list<FeedEntry>(`/api/feed?limit=${limit}`).then((l) => [...l].reverse());
