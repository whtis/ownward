/**
 * 会话派生索引（SQLite + FTS5）：侧栏「最近会话」和跨会话全文搜索都从这里读，不再每次把全部会话重放一遍。
 *
 * 真相仍是 runner journal / legacy session.json / codex rollout；索引只是它们的可重建投影：
 * 每个来源一行 sessions（计数、末句、turn、待审批）+ 若干 messages 行（进 FTS）。签名（来源文件/事件尾巴指纹）
 * 没变就跳过，变了才重投影那一个会话——所以扫描一次在没事发生时只是几十次 stat。
 * 库损坏 / schema 升级 = 删库重建（rebuild()），不需要迁移。
 *
 * 为什么要它（2026-09-13 实测）：/api/dev/recent 原来对 101 个 runner 会话各做一次完整投影，31k 个 payload blob
 * 逐个读盘+sha256 共 3.8s，且整段同步——网页 tasks 页每 60s 拉一次，daemon 每两分钟卡死 4-6s，
 * 恰好撞上就是「打开任务要等好久」。归档会话以前只有标题能搜；现在正文进 FTS，不必先把会话打开。
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { dirname, join } from "path";
import type { DevMsg } from "./kernel/sessions/types.ts";
import { splitEnvelopes } from "./role-context.ts";
import { DATA, log } from "./util.ts";
import { askText } from "./work-items.ts";

export const SESSION_INDEX_SCHEMA = 3;
export type IndexKind = "runner" | "legacy" | "codex";
export type PendingBrief = { toolName?: string; brief?: string };
export type SessionIndexRow = {
  key: string; kind: IndexKind; sessionId: string; taskId: string; providerId: string; signature: string; source: string;
  msgs: number; userMsgs: number; lastText: string; lastRole: string; lastAt: number; turn: string; pending: PendingBrief[]; indexedAt: number;
};
export type SearchHit = {
  key: string; kind: IndexKind; sessionId: string; taskId: string; providerId: string;
  ord: number; role: string; name: string; ts: string; snippet: string; lastAt: number;
};
export type SweepReport = { at: number; ms: number; scanned: number; updated: number; removed: number; runner: number; legacy: number; codex: number; errors: string[] };

/** conversation() 一次最多取多少条 user 消息（看板切线程用；更早的只数个数保住线程编号） */
export const ASKS_LIMIT = 50;
const isAskHead = (text: string) => askText(text) !== null;
const MESSAGE_TEXT_LIMIT = 32_000;   // 只收 user / assistant 正文，工具大输出不进索引；单条截 32K 字兼顾完整核查报告与库体积
const SCHEMA_SQL = `
create table meta(key text primary key, value text not null);
create table sessions(
  key text primary key, kind text not null, session_id text not null, task_id text not null, provider_id text not null,
  signature text not null, source text not null default '', msgs integer not null, user_msgs integer not null,
  last_text text not null, last_role text not null, last_at integer not null, turn text not null, pending_json text not null, indexed_at integer not null);
create index sessions_task on sessions(task_id);
create table messages(id integer primary key, key text not null, ord integer not null, role text not null, name text not null, ts text not null, text text not null);
create index messages_key on messages(key, ord);
create virtual table messages_fts using fts5(text, content='messages', content_rowid='id', tokenize='unicode61');
create trigger messages_ai after insert on messages begin insert into messages_fts(rowid, text) values (new.id, new.text); end;
create trigger messages_ad after delete on messages begin insert into messages_fts(messages_fts, rowid, text) values ('delete', old.id, old.text); end;
`;

/** 预览口径的版本：改了 previewText 的规则就 +1，已有索引在打开时只用库里的 messages 重算末句，不必重投影整份会话。 */
export const PREVIEW_RULES_VERSION = 3;
/** 重算末句时往前看多少条 user / assistant 消息；全是噪音就当没说话（与 summarizeMessages 同口径） */
const PREVIEW_TAIL_LIMIT = 200;

/** CLI 内置的控制类斜杠命令（Claude Code / Codex / Ownward 自己的 /new）。Ownward 对斜杠命令全透传，自定义命令千差万别，
 *  所以只认这张白名单，且整条消息只能是「一个命令 + 同一行的可选参数」：`/tmp 满了怎么办`、`/api 返回 500` 是真话；
 *  `/btw …` 按 input-queue 语义是补充的话，也是真话。 */
const CONTROL_COMMANDS = new Set([
  "compact", "clear", "new", "model", "effort", "fast", "cost", "usage", "context", "status", "help", "init", "memory", "config",
  "permissions", "approvals", "agents", "mcp", "hooks", "login", "logout", "doctor", "export", "rewind", "resume", "plan",
  "review", "diff", "undo", "quit", "exit", "bug", "vim", "add-dir", "statusline", "todos", "release-notes", "output-style", "upgrade", "ide",
]);

/** 不是「真话」的行：白名单里的斜杠命令（/compact、/clear、/model opus…）、<system-reminder> 这类系统行、[Request interrupted…] 标记。 */
export function isPreviewNoise(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  const command = /^\/([A-Za-z][\w-]*)(?:[ \t][^\n]*)?$/.exec(t);
  if (command && CONTROL_COMMANDS.has(command[1].toLowerCase())) return true;
  if (/^<(?:system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|user-prompt-submit-hook|ownward-[\w-]+)\b/.test(t)) return true;
  if (/^\[Request interrupted\b/.test(t)) return true;
  return false;
}

/** 一条消息在预览里该显示的字：user 消息先拆掉信封（角色记忆 / 【用户的决定】 / consult），只剩信封或内部唤醒的就当没说话；噪音行返回 null。 */
export function previewText(role: string, text: string): string | null {
  let t = String(text ?? "").trim();
  if (role === "user") {
    const env = splitEnvelopes(t);
    if (env.consult || env.wakeup) return null;
    t = env.rest.trim();
  }
  return isPreviewNoise(t) ? null : t;
}

/** 从一份消息列表推出侧栏要的读数——与原 /api/dev/recent 的 derive() 同口径。末句跳过斜杠命令、信封、系统行，往前找最后一句真话；全是这些就空串。 */
export function summarizeMessages(messages: readonly DevMsg[]): { msgs: number; userMsgs: number; lastText: string; lastRole: string; lastAt: number } {
  let userMsgs = 0, lastAt = 0;
  for (const m of messages) {
    // 后台自动压缩维护提示（role=system, name=compact）不推进业务 lastAt，避免改乱相对时间或反向冲掉已读态
    if (m.role === "system" && m.name === "compact") continue;
    if (m.role === "user") userMsgs++;
    lastAt = Math.max(lastAt, Date.parse(m.ts || "") || 0);
  }
  const last = lastPreview([...messages].reverse());
  return { msgs: messages.length, userMsgs, ...last, lastAt };
}

function lastPreview(newestFirst: Iterable<{ role: string; text?: string }>): { lastText: string; lastRole: string } {
  for (const m of newestFirst) {
    if (m.role !== "assistant" && m.role !== "user") continue;
    const text = previewText(m.role, m.text ?? "");
    if (text !== null) return { lastText: `${m.role === "user" ? "我：" : ""}${text.slice(0, 160)}`, lastRole: m.role };
  }
  return { lastText: "", lastRole: "" };
}

export class SessionIndexStore {
  private db!: Database;
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    // 打不开（文件不是库 / 半截写坏）或 schema 不对：删库重建。它只是派生物，重扫一遍就回来了。
    let ok = false;
    if (existsSync(file)) {
      try { this.db = SessionIndexStore.open(file); ok = this.schemaCurrent(); if (!ok) this.db.close(false); } catch { try { this.db?.close(false); } catch {} ok = false; }
    }
    if (!ok) { this.wipe(); this.db = SessionIndexStore.open(file); this.db.exec(SCHEMA_SQL); this.db.run("insert into meta(key, value) values ('schema', ?)", [String(SESSION_INDEX_SCHEMA)]); }
    try { this.refreshPreviewsIfStale(); } catch (error) { log(`session index: 预览重算失败，沿用旧末句（${error instanceof Error ? error.message : error}）`); }
  }
  /** 预览规则升级后，已有行的末句要跟着变——但签名没变的会话 sweep 不会重投影。messages 表里正文都在，直接在库里重算 last_text / last_role。 */
  private refreshPreviewsIfStale(): void {
    const current = this.db.query<{ value: string }, []>("select value from meta where key = 'preview'").get()?.value;
    if (current === String(PREVIEW_RULES_VERSION)) return;
    const keys = this.db.query<{ key: string }, []>("select key from sessions").all();
    const update = this.db.prepare("update sessions set last_text = ?, last_role = ? where key = ?");
    this.db.transaction(() => {
      for (const { key } of keys) { const p = lastPreview(this.tailMessages(key)); update.run(p.lastText, p.lastRole, key); }
      this.db.run("insert into meta(key, value) values ('preview', ?) on conflict(key) do update set value = excluded.value", [String(PREVIEW_RULES_VERSION)]);
    })();
  }
  private static open(file: string): Database {
    const db = new Database(file, { create: true });
    try { db.run("pragma journal_mode = wal"); db.run("pragma synchronous = normal"); db.run("pragma busy_timeout = 2000"); return db; }
    catch (error) { try { db.close(false); } catch {} throw error; }
  }
  private schemaCurrent(): boolean {
    try {
      const check = this.db.prepare("select name from sqlite_master where type = 'table' and name = 'meta'");
      try { if (!check.get()) return false; } finally { check.finalize(); }
      const meta = this.db.prepare<{ value: string }, []>("select value from meta where key = 'schema'");
      try { return meta.get()?.value === String(SESSION_INDEX_SCHEMA); } finally { meta.finalize(); }
    } catch { return false; }
  }
  private wipe(): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { for (const suffix of ["", "-wal", "-shm"]) rmSync(this.file + suffix, { force: true }); return; }
      catch (e: any) { if (process.platform === "win32" && (e?.code === "EBUSY" || e?.code === "EPERM") && attempt < 4) { Bun.gc(true); Bun.sleepSync(20 * (attempt + 1)); continue; } throw e; }
    }
  }
  /** 删库重来：schema 升级、库损坏、或用户点「重建索引」。 */
  reset(): void { this.messageDigests.clear(); this.asksBeforeMemo.clear(); this.close(); this.wipe(); this.db = SessionIndexStore.open(this.file); this.db.exec(SCHEMA_SQL); this.db.run("insert into meta(key, value) values ('schema', ?)", [String(SESSION_INDEX_SCHEMA)]); this.refreshPreviewsIfStale(); }
  close(): void { this.db.close(false); if (process.platform === "win32") Bun.gc(true); }

  get(key: string): SessionIndexRow | null { const row = this.db.query("select * from sessions where key = ?").get(key) as any; return row ? rowOf(this.healPreview(row)) : null; }
  list(): SessionIndexRow[] { return (this.db.query("select * from sessions").all() as any[]).map((r) => rowOf(this.healPreview(r))); }
  /** 轻量查询各 taskId 的最新活跃时刻（归档联动对账用，不反序列化消息与 pending） */
  taskLastAts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const row of this.db.query<{ task_id: string; last_at: number }, []>("select task_id, max(last_at) as last_at from sessions group by task_id").all()) {
      if (row.task_id) out.set(row.task_id, row.last_at || 0);
    }
    return out;
  }
  /** 一个会话最近 PREVIEW_TAIL_LIMIT 条 user / assistant 消息（新在前），给 lastPreview 挑末句用。
   *  一次 all() 取回，不用 iterate()：bun:sqlite 的 query() 按 SQL 缓存语句，iterate() 半途 return 会让语句停在步进中，
   *  下一次同一语句再 iterate() 或对同表 UPDATE 就报 SQLITE_MISUSE（W8 预发布 /api/dev/recent 500 的根因）。 */
  private tailMessages(key: string): { role: string; text: string }[] {
    return this.db.query<{ role: string; text: string }, [string, number]>("select role, text from messages where key = ? and role in ('user', 'assistant') order by ord desc limit ?").all(key, PREVIEW_TAIL_LIMIT);
  }
  /** 末句本身就是噪音（「我：/compact」）：就地按库里的 messages 重算并写回。
   *  W8 实测预发布 4519：meta 已是当前版本，库里却还是「我：/compact」——数据根被不同分支的 daemon 轮流用（own stage --ref），
   *  没有这套规则的旧代码照旧写末句、也不碰 meta 版本号，版本号判不出来。读的时候认出噪音就自愈，不依赖谁写的。 */
  private healPreview(r: any): any {
    const lt = String(r.last_text || "");
    if (!lt || !isPreviewNoise(lt.replace(/^我：/, ""))) return r;
    const p = lastPreview(this.tailMessages(r.key));
    // GET 路径上的回写（W8 评审 M6）：库被 sweep 占着写锁 / 只读 / 坏了都不许把读挂掉——写不进就只返回内存里修好的这一行，下次读再修
    try { this.db.run("update sessions set last_text = ?, last_role = ? where key = ?", [p.lastText, p.lastRole, r.key]); }
    catch (error) { log(`session index: 末句自愈没写回（${error instanceof Error ? error.message : error}），这次只改返回值`); }
    return { ...r, last_text: p.lastText, last_role: p.lastRole };
  }
  /** 各会话最近一次已落库的 user/assistant 正文摘要：仅活动态（delta/usage/turn/pending）变化时跳过整表 delete+insert 与 FTS5 重建 */
  private readonly messageDigests = new Map<string, string>();
  signatures(): Map<string, string> { return new Map((this.db.query<{ key: string; signature: string }, []>("select key, signature from sessions").all()).map((r) => [r.key, r.signature])); }
  upsert(row: Omit<SessionIndexRow, "indexedAt">, messages: readonly DevMsg[]): void {
    const indexed: { ord: number; role: string; name: string; ts: string; text: string }[] = [];
    const hasher = new Bun.CryptoHasher("sha256");
    messages.forEach((m, ord) => {
      if (m.role !== "user" && m.role !== "assistant") return;
      const text = String(m.text ?? "").slice(0, MESSAGE_TEXT_LIMIT);
      if (!text.trim()) return;
      const name = m.name ?? "", ts = m.ts ?? "";
      indexed.push({ ord, role: m.role, name, ts, text });
      hasher.update(`${ord}\0${m.role}\0${name}\0${ts}\0${text}\n`);
    });
    const contentDigest = hasher.digest("hex");
    const rewriteMessages = this.messageDigests.get(row.key) !== contentDigest;
    const write = this.db.transaction(() => {
      if (rewriteMessages) {
        this.db.run("delete from messages where key = ?", [row.key]);
        const insert = this.db.prepare("insert into messages(key, ord, role, name, ts, text) values (?, ?, ?, ?, ?, ?)");
        for (const item of indexed) insert.run(row.key, item.ord, item.role, item.name, item.ts, item.text);
      }
      this.db.run(`insert into sessions(key, kind, session_id, task_id, provider_id, signature, source, msgs, user_msgs, last_text, last_role, last_at, turn, pending_json, indexed_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(key) do update set kind = excluded.kind, session_id = excluded.session_id, task_id = excluded.task_id, provider_id = excluded.provider_id, signature = excluded.signature, source = excluded.source,
          msgs = excluded.msgs, user_msgs = excluded.user_msgs, last_text = excluded.last_text, last_role = excluded.last_role, last_at = excluded.last_at, turn = excluded.turn, pending_json = excluded.pending_json, indexed_at = excluded.indexed_at`,
        [row.key, row.kind, row.sessionId, row.taskId, row.providerId, row.signature, row.source, row.msgs, row.userMsgs, row.lastText, row.lastRole, Math.round(row.lastAt), row.turn, JSON.stringify(row.pending), Date.now()]);
    });
    write();
    if (rewriteMessages) {
      this.messageDigests.set(row.key, contentDigest);
      for (const k of this.asksBeforeMemo.keys()) if (k.startsWith(`${row.key}\0`)) this.asksBeforeMemo.delete(k);
    }
  }
  /** 一个会话里人的全部问（user 消息，截前 400 字）+ 尾部 tail 条 user / assistant 消息：work-items.ts 切线程用。
   *  只走两条索引查询，不碰会话本体；尾部不算工具与思考，200 条够覆盖最近几问 */
  conversation(key: string, tail = 200, textLimit = 4_000, maxAsks = ASKS_LIMIT): { asks: { ord: number; role: string; text: string; ts: string }[]; msgs: { ord: number; role: string; text: string; ts: string }[]; asksBefore?: number } {
    // 只取最近 maxAsks 条 user 消息（看板每 tick 对最多 100 个会话各查一次，长会话以前一次拉回几百条 400 字的问）。
    // 更早的问只为了让线程编号（#n）稳定：数一下窗口之前有几条算「人的一问」，只读前 48 个字（askText 只看开头）
    const asks = (this.db.query("select ord, role, substr(text, 1, 400) as text, ts from messages where key = ? and role = 'user' order by ord desc limit ?").all(key, Math.max(1, Math.floor(maxAsks))) as any[]).reverse();
    const msgs = (this.db.query("select ord, role, substr(text, 1, ?) as text, ts from messages where key = ? and role in ('user', 'assistant') order by ord desc limit ?").all(textLimit, key, Math.max(1, Math.min(200, Math.floor(tail)))) as any[]).reverse();
    if (asks.length < maxAsks) return { asks, msgs };
    const boundary = asks[0].ord, memoKey = `${key}\0${boundary}`;
    let before = this.asksBeforeMemo.get(memoKey);
    if (before === undefined) {
      const heads = this.db.query("select substr(text, 1, 48) as text from messages where key = ? and role = 'user' and ord < ?").all(key, boundary) as { text: string }[];
      before = heads.filter((h) => isAskHead(h.text)).length;
      if (this.asksBeforeMemo.size > 500) this.asksBeforeMemo.clear();
      this.asksBeforeMemo.set(memoKey, before);
    }
    return { asks, msgs, asksBefore: before };
  }
  /** 窗口之前的问数：消息按 ord 只追加，窗口起点不变就不会变 */
  private readonly asksBeforeMemo = new Map<string, number>();
  remove(key: string): void { this.messageDigests.delete(key); this.db.transaction(() => { this.db.run("delete from messages where key = ?", [key]); this.db.run("delete from sessions where key = ?", [key]); })(); }
  /** 滚动裁剪：清理超过 maxAgeDays 未活跃且非运行中会话的 messages 明细（保留 sessions 摘要行），防止索引无限增长。 */
  pruneOldMessages(maxAgeDays = 30, now = Date.now()): number {
    const cutoff = now - Math.max(1, maxAgeDays) * 86_400_000;
    const before = (this.db.query("select count(*) as n from messages").get() as { n: number } | null)?.n ?? 0;
    this.db.run(
      "delete from messages where key in (select key from sessions where last_at > 0 and last_at < ? and turn != 'running')",
      [cutoff],
    );
    const after = (this.db.query("select count(*) as n from messages").get() as { n: number } | null)?.n ?? 0;
    const pruned = Math.max(0, before - after);
    if (pruned > 0) this.messageDigests.clear();
    return pruned;
  }
  /** ⌘K 按消息时间取前 N 条。先排除不能打开的任务，再截断，避免内部会话占满名额。 */
  messageMatches(q: string, taskIds: string[], limit: number, hiddenNames: string[] = []) {
    if (!taskIds.length || [...q].length < 2) return [];
    const like = `%${q.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.query<{ taskId: string; indexKey: string; ord: number; ts: string; role: string; text: string }, [string, string, string, number]>(`
      select s.task_id as taskId, s.key as indexKey, m.ord, m.ts, m.role, m.text
      from messages m join sessions s on s.key = m.key
      where s.task_id in (select value from json_each(?)) and m.text like ? escape '\\'
        and m.name not in (select value from json_each(?))
      order by round(unixepoch(m.ts, 'subsec') * 1000) desc, s.task_id, m.ord desc, s.key
      limit ?
    `).all(JSON.stringify(taskIds), like, JSON.stringify(hiddenNames), limit);
  }
  /** 接力会把多份索引串成一个会话，回执也会占位。只用属于当前任务的索引原文核对投影。 */
  locateMessage(taskId: string, key: string, ord: number, messages: readonly DevMsg[], lineage: readonly { sessionId: string }[] = []): number {
    const row = this.db.query<{ owner: string; ts: string; role: string; text: string }, [string, number]>(`
      select s.task_id as owner, m.ts, m.role, m.text from messages m join sessions s on s.key = m.key
      where m.key = ? and m.ord = ?
    `).get(key, ord);
    if (!row || (row.owner !== taskId && !(key === `runner:${row.owner}` && lineage.some((s) => s.sessionId === row.owner)))) return -1;
    const same = (m: DevMsg) => m.role === row.role && (!row.ts || row.ts === m.ts)
      && (m.text || "").slice(0, MESSAGE_TEXT_LIMIT) === row.text;
    if (messages[ord] && same(messages[ord])) return ord;
    const i = messages.findIndex(same);
    return i >= 0 && i === messages.findLastIndex(same) ? i : -1;
  }
  /** 全文搜索：unicode61 词法索引 + 子串精准匹配兜底（去重保序，彻底告别 1.3GB trigram 膨胀）。 */
  search(query: string, limit = 30, visibleTaskIds?: readonly string[]): SearchHit[] {
    const q = query.trim(); if ([...q].length < 2) return [];
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const cols = "m.key, m.ord, m.role, m.name, m.ts, m.text, s.kind, s.session_id, s.task_id, s.provider_id, s.last_at";
    const hasCjk = /[\u3000-\u9fff\uf900-\ufaff]/.test(q);
    const seen = new Set<string>(), out: SearchHit[] = [];
    const pushRows = (rows: any[]) => {
      for (const r of rows) {
        const id = `${r.key}:${r.ord}`;
        if (seen.has(id)) continue;
        const rawText = String(r.text ?? "");
        if (!rawText.toLowerCase().includes(q.toLowerCase())) continue;
        seen.add(id);
        out.push({
          key: r.key, kind: r.kind, sessionId: r.session_id, taskId: r.task_id, providerId: r.provider_id,
          ord: r.ord, role: r.role, name: r.name, ts: r.ts, snippet: makeSnippet(rawText, q), lastAt: r.last_at,
        });
        if (out.length >= n) break;
      }
    };
    const like = `%${q.replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`;
    if (visibleTaskIds) {
      // 会话搜索先限定可打开的任务，每个会话只取最后一次命中。按消息截断会让单个高频词挤掉旧会话。
      // messages_key(key, ord) 从末尾查到第一条即停，窗口函数只处理命中的会话 id，不复制大段正文。
      const rows = this.db.query(`
        with hits as (
          select s.key, s.task_id, s.last_at, (
            select id from messages where key = s.key and text like ? escape '\\' order by ord desc limit 1
          ) as message_id
          from sessions s where s.task_id in (select value from json_each(?))
        ), ranked as (
          select *, row_number() over (partition by task_id order by last_at desc, key) as rank
          from hits where message_id is not null
        )
        select ${cols} from ranked r join sessions s on s.key = r.key join messages m on m.id = r.message_id
        where r.rank = 1 order by s.last_at desc, m.ord desc limit ?
      `).all(like, JSON.stringify(visibleTaskIds), n);
      pushRows(rows);
      return out;
    }
    if (!hasCjk && [...q].length >= 3 && /[A-Za-z0-9]{2}/.test(q)) {
      try {
        const ftsRows = this.db.query(`select ${cols} from messages_fts join messages m on m.id = messages_fts.rowid join sessions s on s.key = m.key where messages_fts match ? order by s.last_at desc, m.ord desc limit ?`).all(`"${q.replaceAll('"', '""')}"`, n * 2);
        pushRows(ftsRows as any[]);
      } catch { /* FTS 特殊字符退回 LIKE */ }
    }
    if (out.length < n) {
      const likeRows = this.db.query(`select ${cols} from messages m join sessions s on s.key = m.key where m.text like ? escape '\\' order by s.last_at desc, m.ord desc limit ?`).all(like, n * 2);
      pushRows(likeRows as any[]);
    }
    out.sort((a, b) => b.lastAt - a.lastAt || b.ord - a.ord);
    return out.slice(0, n);
  }
  stats(): { sessions: number; messages: number; bytes: number } {
    const sessions = (this.db.query<{ n: number }, []>("select count(*) as n from sessions").get()?.n) ?? 0, messages = (this.db.query<{ n: number }, []>("select count(*) as n from messages").get()?.n) ?? 0;
    let bytes = 0; try { bytes = statSync(this.file).size; } catch { /* 还没落盘 */ }
    return { sessions, messages, bytes };
  }
}
function makeSnippet(text: string, q: string): string {
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text.slice(0, 120);
  const start = Math.max(0, idx - 32), end = Math.min(text.length, idx + q.length + 48);
  return `${start > 0 ? "…" : ""}${text.slice(start, idx)}[${text.slice(idx, idx + q.length)}]${text.slice(idx + q.length, end)}${end < text.length ? "…" : ""}`;
}
function rowOf(r: any): SessionIndexRow {
  let pending: PendingBrief[] = []; try { pending = JSON.parse(r.pending_json); } catch { /* 坏行当无待审批 */ }
  return { key: r.key, kind: r.kind, sessionId: r.session_id, taskId: r.task_id, providerId: r.provider_id, signature: r.signature, source: r.source ?? "", msgs: r.msgs, userMsgs: r.user_msgs, lastText: r.last_text, lastRole: r.last_role, lastAt: r.last_at, turn: r.turn, pending, indexedAt: r.indexed_at };
}

// ---- 扫描：三类来源各自签名，变了才重投影 ----
const stores = new Map<string, SessionIndexStore>();
const services = new Map<string, import("./kernel/sessions/service.ts").KernelSessionService>();
const sweeps = new Map<string, { last?: SweepReport; inflight?: Promise<SweepReport> }>();
export function sessionIndex(dataRoot = DATA): SessionIndexStore {
  let store = stores.get(dataRoot);
  if (!store) {
    const file = join(dataRoot, "index", "sessions-v4.sqlite");
    try { store = new SessionIndexStore(file); }
    catch (error) {
      log(`session index: 打不开，删库重建（${error instanceof Error ? error.message : error}）`);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
      store = new SessionIndexStore(file);
    }
    stores.set(dataRoot, store);
  }
  return store;
}
const yieldLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const fileSignature = (file: string): string | null => { try { const st = statSync(file); return `${st.size}:${st.mtimeMs}`; } catch { return null; } };
const CODEX_ROLLOUT_QUIET_MS = 120_000;   // 正在被 codex 写的 rollout（几十 MB）别每次都整份重解析，等它安静下来

/** 收敛历史 legacy `.session.json` 中因异常退出/中断残留的运行态（V4 已无 legacy 写链，任务已 exited/done 时不可能仍在运行或待审批）。 */
export function normalizeLegacySessionState(
  task: { status?: string; exitCode?: number | null; endedAt?: string },
  raw: { turn?: unknown; pending?: unknown; pendingPerms?: unknown },
): { turn: string; pending: PendingBrief[] } {
  const ended = task.status === "exited" || task.status === "done";
  const rawTurn = typeof raw.turn === "string" ? raw.turn : "";
  const rawPending = ((raw.pending ?? raw.pendingPerms ?? []) as any[]).map((p) => ({ toolName: p?.toolName, brief: p?.brief }));
  if (!ended) return { turn: rawTurn, pending: rawPending };
  const turn = rawTurn === "running" ? "idle" : rawTurn;
  const clearPending = task.status === "done" || task.exitCode != null || Boolean(task.endedAt) || rawTurn === "running";
  return { turn, pending: clearPending ? [] : rawPending };
}

/** 扫一遍所有来源，把变了的会话重新入库。maxAgeMs 内扫过就直接复用上次结果；并发调用合并成一次。 */
export async function sweepSessionIndex(opts: { dataRoot?: string; maxAgeMs?: number; roots?: string[]; force?: boolean } = {}): Promise<SweepReport> {
  const dataRoot = opts.dataRoot ?? DATA, slot = sweeps.get(dataRoot) ?? {}; sweeps.set(dataRoot, slot);
  if (!opts.force && slot.last && Date.now() - slot.last.at < (opts.maxAgeMs ?? 0)) return slot.last;
  if (slot.inflight) return slot.inflight;
  slot.inflight = runSweep(dataRoot, opts.roots ?? [], !!opts.force).then((report) => { slot.last = report; return report; }).finally(() => { slot.inflight = undefined; });
  return slot.inflight;
}
export function lastSweepReport(dataRoot = DATA): SweepReport | undefined { return sweeps.get(dataRoot)?.last; }

async function runSweep(dataRoot: string, roots: string[], force: boolean): Promise<SweepReport> {
  const started = Date.now(), report: SweepReport = { at: started, ms: 0, scanned: 0, updated: 0, removed: 0, runner: 0, legacy: 0, codex: 0, errors: [] };
  const seen = new Set<string>();   // 本轮见到的来源；扫描无误时，库里多出来的行就是被删/改名的任务或会话，要回收
  const store = sessionIndex(dataRoot);
  if (force) store.reset();
  const known = store.signatures();
  const { loadTasks } = await import("./dispatch.ts");
  const tasks = loadTasks().filter((t) => t.engine);
  // 只有 runner 会话（source ≠ legacy）的任务才由 journal 投影；legacy 身份记录只是把旧任务登记进仓库，
  // 它们的正文仍在 tasks/<id>.session.json——按 sessionByTask 一刀切会把这些老会话全漏掉
  const runnerByTask = new Set<string>(), runnerSessions: import("./sessions/repository.ts").SessionRecord[] = [];
  let repoOk = true, runnerOk = true;
  try {
    const { SessionRepository } = await import("./sessions/repository.ts");
    for (const session of new SessionRepository(dataRoot).list()) {
      if (session.source === "legacy") continue;
      for (const taskId of session.taskIds) runnerByTask.add(taskId);
      runnerSessions.push(session);
    }
  } catch (error) { repoOk = false; report.errors.push(`repository: ${error instanceof Error ? error.message : error}`); }

  // 1) runner 会话：一次读稳 journal，按会话签名比对，变了的才投影（批量扫描每 50 条或投影后让出事件循环，避免连续同步卡死）
  if (runnerSessions.length) {
    try {
      const { KernelSessionService, readStableRunnerSnapshot } = await import("./kernel/sessions/service.ts");
      let service = services.get(dataRoot); if (!service) { service = new KernelSessionService(dataRoot, { roots }); services.set(dataRoot, service); }
      const snapshot = readStableRunnerSnapshot(dataRoot);
      for (const session of runnerSessions) {
        report.scanned++;
        if (report.scanned % 50 === 0) await yieldLoop();
        const key = `runner:${session.id}`;
        try {
          const signature = service.indexSignature(session.id, snapshot, session);
          if (signature === null) continue;
          seen.add(key);
          if (!force && known.get(key) === signature) continue;
          const view = service.projectForIndex(session.id, snapshot, session); if (!view) continue;
          const summary = summarizeMessages(view.state.messages);
          store.upsert({ key, kind: "runner", sessionId: session.id, taskId: session.taskIds.at(-1) ?? session.id, providerId: view.state.providerId ?? session.providerId, signature: view.signature, source: "",
            ...summary, lastAt: Math.max(summary.lastAt, view.state.lastActivityAt || 0), turn: view.state.turn || "",
            pending: (view.state.pending as any[] ?? []).map((p) => ({ toolName: p?.toolName, brief: p?.brief })) }, view.state.messages);
          report.updated++; report.runner++;
          await yieldLoop();
        } catch (error) { report.errors.push(`${key}: ${error instanceof Error ? error.message : error}`); }
      }
    } catch (error) { runnerOk = false; report.errors.push(`runner journal: ${error instanceof Error ? error.message : error}`); }
  }

  // 2) legacy 会话文件 / 3) codex rollout：没有 runner 会话的任务才看它们；文件指纹没变就跳过
  for (const t of tasks) {
    if (runnerByTask.has(t.id)) continue;
    report.scanned++;
    if (report.scanned % 50 === 0) await yieldLoop();
    const legacyFile = join(dataRoot, "tasks", `${t.id}.session.json`), legacySig = fileSignature(legacyFile);
    if (legacySig !== null) {
      const key = `legacy:${t.id}`;
      seen.add(key);
      const legacyIndexSig = `legacy:v2:${legacySig}:${t.status}:${t.exitCode ?? ""}:${t.endedAt ? 1 : 0}`;
      if (!force && known.get(key) === legacyIndexSig) continue;
      try {
        const s = JSON.parse(readFileSync(legacyFile, "utf8"));
        const messages: DevMsg[] = Array.isArray(s.messages) ? s.messages.filter((m: any) => m && typeof m.text === "string") : [];
        const summary = summarizeMessages(messages);
        const normalized = normalizeLegacySessionState(t, s);
        store.upsert({ key, kind: "legacy", sessionId: t.id, taskId: t.id, providerId: t.mode === "codex-bg" ? "codex" : t.mode === "codebuddy-bg" ? "codebuddy" : t.mode === "agy-bg" ? "agy" : t.mode === "pi-bg" ? "pi" : "claude", signature: legacyIndexSig, source: legacyFile,
          ...summary, lastAt: s.lastActivityAt || summary.lastAt, turn: normalized.turn, pending: normalized.pending }, messages);
        report.updated++; report.legacy++;
      } catch (error) { report.errors.push(`${key}: ${error instanceof Error ? error.message : error}`); }
      continue;
    }
    const metaFile = join(dataRoot, "tasks", `${t.id}.codex.json`);
    if (!existsSync(metaFile)) continue;
    const key = `codex:${t.id}`;
    seen.add(key);
    try {
      const existing = known.get(key);
      // rollout 已清理：签名按小时变，同一小时内直接跳过，避免每 5s 遍历一次 ~/.codex/sessions
      const missingSig = `codex:missing:${Math.floor(Date.now() / 3_600_000)}`;
      if (!force && existing === missingSig) continue;
      const meta = JSON.parse(readFileSync(metaFile, "utf8"));
      const { findCodexRolloutPath, readCodexMessages } = await import("./codex-sessions.ts");
      let path = store.get(key)?.source || "";
      if (!path || !existsSync(path)) path = findCodexRolloutPath(String(meta.rolloutId || ""), meta.home || "codex") ?? "";
      if (!path) {
        if (existing !== missingSig) store.upsert({ key, kind: "codex", sessionId: `cdx:${meta.rolloutId}`, taskId: t.id, providerId: "codex", signature: missingSig, source: "", msgs: 0, userMsgs: 0, lastText: "", lastRole: "", lastAt: 0, turn: "", pending: [] }, []);
        continue;
      }
      const st = statSync(path), signature = `codex:${st.size}:${st.mtimeMs}`;
      if (!force && existing === signature) continue;
      if (existing && Date.now() - st.mtimeMs < CODEX_ROLLOUT_QUIET_MS) continue;   // 还在被写：等安静再解析
      const messages = readCodexMessages(path).messages as DevMsg[], summary = summarizeMessages(messages);
      store.upsert({ key, kind: "codex", sessionId: `cdx:${meta.rolloutId}`, taskId: t.id, providerId: "codex", signature, source: path, ...summary, lastAt: Math.max(summary.lastAt, Math.floor(st.mtimeMs)), turn: "", pending: [] }, messages);
      report.updated++; report.codex++;
      await yieldLoop();
    } catch { /* rollout 掉出最近窗口/已清理：按空壳处理，和原 recent 一致 */ }
  }
  // 回收：来源已经不在的行（任务被删、会话改名）。哪一类扫描出过错就不动哪一类——读不到不等于没了
  for (const key of known.keys()) {
    if (seen.has(key)) continue;
    const kind = key.slice(0, key.indexOf(":"));
    if (kind === "runner" ? (repoOk && runnerOk) : repoOk) { store.remove(key); report.removed++; }
  }
  report.ms = Date.now() - started;
  if (report.updated || report.removed || report.errors.length) log(`session index: 扫 ${report.scanned} 更新 ${report.updated}（runner ${report.runner} legacy ${report.legacy} codex ${report.codex}）回收 ${report.removed} ${report.ms}ms${report.errors.length ? `，${report.errors.length} 个来源出错：${report.errors[0]}` : ""}`);
  return report;
}
