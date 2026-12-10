// 来源页用到的接口形状（服务端在 src/workbench.ts 现拼的，src/contract 还没有对应类型——见 W4 汇报）。只抄界面真用到的字段。

/** GET /api/lark/chats 的一行（数组；源没开 / 出错时是 { ok:false, msg }） */
export interface LarkChat {
  chat_id: string; name: string; mode?: string; target_type?: string;
  last_text: string; last_ts: number; last_sender: string; unread: number; deleted?: boolean;
}
/** GET /api/lark/messages?chat_id= 的一条（时间正序；ts 是飞书原样的 ms 字符串或 "YYYY-MM-DD HH:mm:ss"） */
export interface LarkMsg { id: string; sender: string; ts: string; text: string; mine: boolean; pending?: boolean; failed?: string }
/** GET /api/lark/digest（src/lark-digest.ts LarkDailyMsg） */
export interface LarkDailyMsg { id: string; chat_id: string; chat_name?: string; sender?: string; ts?: number | string; text?: string; selected?: boolean }
export interface LarkDigest { date: string; messages: LarkDailyMsg[] }
/** GET /api/calendar/today（src/calendar.ts Meeting） */
export interface Meeting { id: string; title: string; start: string; end: string; organizer: string; meetingUrl: string; appLink: string }

/** GET /api/gmail/inbox | /api/gmail/search 的一封 */
export interface MailItem { id: string; account: string; from: string; subject: string; date: string; snippet: string; unread: boolean }
/** GET /api/gmail/message?id=&account= */
export interface MailDetail { ok: boolean; msg?: string; from?: string; to?: string; subject?: string; date?: string; threadId?: string; body?: string }

/** GET /api/actions 的一行（src/actions.ts Action 的子集）：预制回复草稿挂在 stage 上 */
export interface ActionLite {
  id: string; kind: string; source: string; title: string; state: string;
  ref: { chat_id?: string; mail_id?: string; url?: string };
  stage?: { status: string; kind: string; preview?: string; error?: string };
}
/** GET /api/actions/stage?id=（src/actions.ts StageArtifact） */
export interface StageArtifact { actionId: string; kind: string; body: string; caveats: string[]; basis: { label: string; at?: string }[]; createdAt: string }

/** /api/feed 与 SSE feed 一条（src/feed.ts FeedEntry） */
export interface FeedEntry {
  id?: string;
  ts: string; kind: "notify" | "log" | string; source: string; text: string;
  detail?: string; channels?: string[]; link?: string;
  route?: string; taskId?: string; sessionId?: string; threadId?: string; roomId?: string; decisionId?: string;
  chat_id?: string; mail_id?: string;
}
