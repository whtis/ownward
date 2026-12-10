// 飞书：左边会话列表（待处理 / 已处理、单聊 / 群聊筛选、未读、删除、清除已读）+ 会前提醒卡；右边消息流或「今日总结」（勾选进日报）。
// 消息 8s 轮询、增量合并（lark-model.ts mergeLarkMsgs），发送前页内确认；有预制回复草稿可以一键填进回复框。
// 窄屏（<760px）列表和会话只显示一个（data-view）。接口照旧 web/lark.js。
import { useEffect, useRef, useState } from "preact/hooks";
import type { ApiError } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { effectivePaneWidth } from "../state/panes.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import { Md } from "../work/bits.tsx";
import { larkChats, larkDelete, larkDigest, larkDigestAll, larkDigestPull, larkDigestToggle, larkDoc, larkDocSave, larkHideRead, larkMessages, larkSend, todayMeetings } from "./api.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { ConfirmSend, usePoll } from "./bits.tsx";
import { badgeText, digestByChat, feishuDocs, filterChats, larkTsMs, mergeLarkMsgs, optimisticMsg, splitChats, upcomingMeetings, type ChatFilter } from "./lark-model.ts";
import type { LarkChat, LarkDigest, LarkMsg, Meeting } from "./types.ts";

const tr = (k: string, ...a: Array<string | number>) => t(k, ...a);

function ChatRow({ c, on, onOpen, onDelete }: { c: LarkChat; on: boolean; onOpen: () => void; onDelete: () => void }) {
  return (
    <div class="nx-src-row" data-on={on ? "true" : undefined} data-unread={c.unread ? "true" : undefined}>
      <button type="button" class="nx-src-row-main" onClick={onOpen} aria-current={on ? "true" : undefined}>
        <span class="nx-src-row-top">
          <span class="nx-src-tag">{t(c.mode === "p2p" ? "单聊" : "群")}</span>
          <span class="nx-src-row-name">{c.name}</span>
          {c.unread > 0 && <span class="nx-src-unread" aria-label={t("{0} 条未读", c.unread)}>{badgeText(c.unread)}</span>}
          <span class="nx-dim mono">{c.last_ts ? ageText(c.last_ts, Date.now(), tr) : ""}</span>
        </span>
        {c.last_text && <span class="nx-src-row-sub">{c.last_sender && c.mode !== "p2p" ? `${c.last_sender}：` : ""}{c.last_text}</span>}
      </button>
      <button type="button" class="nx-icon-btn nx-src-row-x" title={t("删除会话（来新消息会浮现，读完自动消失）")} aria-label={t("删除会话 {0}", c.name)} onClick={onDelete}>✕</button>
    </div>
  );
}

function MeetingCard({ list }: { list: (Meeting & { live: boolean; inMin: number })[] }) {
  if (!list.length) return null;
  return (
    <div class="nx-src-meet" role="status">
      {list.map((m) => {
        const go = safeUrl(m.meetingUrl), link = safeUrl(m.appLink);
        return (
          <div key={m.id} class="nx-src-meet-row" data-live={m.live ? "true" : undefined}>
            <span class="nx-src-meet-when">{m.live ? t("进行中") : t("{0} 分钟后", Math.max(0, m.inMin))}</span>
            <span class="nx-src-meet-t"><b>{m.title || t("（无标题会议）")}</b><span class="nx-dim">{formatTime(m.start, "time")}–{formatTime(m.end, "time")}{m.organizer ? ` · ${m.organizer}` : ""}</span></span>
            {go && <a class="nx-btn sm primary" href={go} target="_blank" rel="noopener">{t("入会")}</a>}
            {!go && link && <a class="nx-btn sm ghost" href={link} target="_blank" rel="noopener">{t("日程")}</a>}
          </div>
        );
      })}
    </div>
  );
}

type DocPreview = { ok: boolean; title?: string; excerpt?: string; msg?: string } | "loading";
function DocChips({ urls, previews, onPreview }: { urls: string[]; previews: Map<string, DocPreview>; onPreview: (u: string) => void }) {
  return (
    <div class="nx-src-docs">
      {urls.map((u) => {
        const p = previews.get(u), href = safeUrl(u);
        if (!href) return null;
        return (
          <div key={u} class="nx-src-doc">
            <span><span class="nx-src-doc-k">{t("文档")}</span>{p === "loading" ? t("解析中…") : p?.ok ? <b>{p.title || t("飞书文档")}</b> : p ? t("预览失败：{0}", p.msg || "") : t("飞书文档")}</span>
            {!p && <button type="button" class="nx-btn sm ghost" onClick={() => onPreview(u)}>{t("预览")}</button>}
            <a class="nx-btn sm ghost" href={href} target="_blank" rel="noopener">{t("打开")}</a>
            {p && p !== "loading" && p.ok && <button type="button" class="nx-btn sm ghost" onClick={async () => { const r = await larkDocSave(u, p.title || ""); toast(r.ok ? r.msg || t("已收藏到收件箱") : t("没收藏上：{0}", r.msg), r.ok ? "info" : "bad"); }}>{t("收藏")}</button>}
            {p && p !== "loading" && p.ok && p.excerpt && <div class="nx-dim nx-src-doc-ex">{p.excerpt.slice(0, 200)}</div>}
          </div>
        );
      })}
    </div>
  );
}

function DigestPanel() {
  const [d, setD] = useState<LarkDigest | null>(null), [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  const load = () => larkDigest().then((x) => { setD({ date: x.date, messages: Array.isArray(x.messages) ? x.messages : [] }); setErr(""); }, (e) => setErr((e as ApiError).message));
  useEffect(() => { void load(); }, []);
  if (err) return <div class="nx-state" data-state="error">{t("今日总结没载进来：{0}", err)}<div><button type="button" class="nx-btn sm" onClick={() => void load()}>{t("重试")}</button></div></div>;
  if (!d) return <ListSkeleton rows={6} label={t("正在加载今日总结…")} />;
  const msgs = d.messages, n = msgs.filter((m) => m.selected).length;
  // 先在本地改，服务端没认就改回去并照实说（规则 9）
  const setSel = async (ids: string[], v: boolean) => {
    const before = d;
    setD({ ...d, messages: msgs.map((m) => (ids.includes(m.id) ? { ...m, selected: v } : m)) });
    const rs = await Promise.all(ids.map((id) => larkDigestToggle(d.date, id, v)));
    const bad = rs.filter((r) => !r.ok);
    if (bad.length) { setD(before); toast(t("{0} 条没改成：{1}", bad.length, bad[0].ok ? "" : bad[0].msg), "bad"); }
  };
  const all = async (v: boolean) => {
    const r = await larkDigestAll(d.date, v);
    toast(r.ok ? r.msg || t("已更新") : t("没改成：{0}", r.msg), r.ok ? "info" : "bad");
    void load();
  };
  const pull = async () => {
    setBusy(true); toast(t("收割中…"));
    const r = await larkDigestPull();
    setBusy(false);
    toast(r.ok ? r.msg || t("完成") : t("没收成：{0}", r.msg), r.ok ? "info" : "bad");
    if (r.ok) void load();
  };
  return (
    <div class="nx-src-digest">
      <div class="nx-src-digest-bar">
        <span class="nx-dim">{t("{0} · 已选 {1} / {2} 条进日报", d.date || "", n, msgs.length)}</span>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" onClick={() => void all(true)}>{t("全选")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={() => void all(false)}>{t("全不选")}</button>
        <button type="button" class="nx-btn sm" disabled={busy} title={t("手动拉取今天此刻之前的飞书消息")} onClick={() => void pull()}>{t("重新收割")}</button>
      </div>
      <p class="nx-dim">{t("日报只取勾选的私聊消息；取消勾选就不进今晚的日报。")}</p>
      {!msgs.length ? <div class="nx-state">{t("今日暂无飞书消息（可点「重新收割」手动拉取）")}</div> : digestByChat(msgs).map((g) => (
        <section key={g.chatId} class="nx-src-digest-grp">
          <label class="nx-check-l nx-src-digest-h">
            <input type="checkbox" checked={g.state === "all"} ref={(el) => { if (el) el.indeterminate = g.state === "some"; }}
              onChange={(e) => void setSel(g.msgs.map((m) => m.id), (e.target as HTMLInputElement).checked)} />
            <b>{g.name}</b><span class="nx-dim">{g.msgs.filter((m) => m.selected).length}/{g.msgs.length}</span>
          </label>
          {g.msgs.map((m) => (
            <label key={m.id} class="nx-src-digest-msg">
              <input type="checkbox" checked={!!m.selected} onChange={(e) => void setSel([m.id], (e.target as HTMLInputElement).checked)} />
              <span class="nx-src-digest-body"><span class="nx-dim">{m.sender || ""} · {m.ts ? formatTime(typeof m.ts === "number" ? m.ts : larkTsMs(m.ts), "time") : ""}</span><span>{m.text || ""}</span></span>
            </label>
          ))}
        </section>
      ))}
    </div>
  );
}

function ChatView({ chat, onBack, onDeleted, onRead }: { chat: LarkChat; onBack: () => void; onDeleted: () => void; onRead: () => void }) {
  const [msgs, setMsgs] = useState<LarkMsg[]>([]), [loaded, setLoaded] = useState(false), [err, setErr] = useState("");
  const [text, setText] = useState(""), [confirm, setConfirm] = useState<string | null>(null), [sending, setSending] = useState(false);
  const [docs, setDocs] = useState<Map<string, DocPreview>>(new Map());
  const scroller = useRef<HTMLDivElement>(null), inflight = useRef(0), cid = chat.chat_id;

  const stickBottom = () => { const sc = scroller.current; if (sc) requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; }); };
  const nearBottom = () => { const sc = scroller.current; return !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80; };
  const load = async (first = false) => {
    // 发送在途不重拉：乐观气泡要等服务端那份出现才认领，中途拉一次照样能合并，但会让「发送中」闪掉
    if (inflight.current && !first) return;
    try {
      const inc = await larkMessages(cid);
      const near = nearBottom();
      setMsgs((cur) => mergeLarkMsgs(cur, inc).list);
      setErr(""); setLoaded(true);
      onRead();
      if (first || near) stickBottom();
    } catch (e) { setErr((e as ApiError).message || String(e)); setLoaded(true); }
  };
  useEffect(() => {
    setMsgs([]); setLoaded(false); setErr(""); setText(""); setConfirm(null);
    void load(true);
  }, [cid]);
  usePoll(() => void load(), 8000, [cid]);

  const ask = () => { const v = text.trim(); if (v) setConfirm(v); };
  const send = async () => {
    const v = confirm; if (!v) return;
    setSending(true); inflight.current++;
    const opt = optimisticMsg(v);
    setMsgs((cur) => [...cur, opt]); stickBottom();
    const r = await larkSend(cid, v);
    inflight.current--; setSending(false);
    if (!r.ok) {
      // 发失败：乐观气泡标成失败、原文放回输入框，人看得见没发出去（规则 9）
      setMsgs((cur) => cur.map((m) => (m.id === opt.id ? { ...m, pending: false, failed: r.msg || t("没发出去") } : m)));
      setText(v); setConfirm(null);
      toast(t("没发出去：{0}", r.msg), "bad");
      return;
    }
    setConfirm(null); setText("");
    toast(r.msg || t("已发送"));
    void load();
  };
  const del = async () => {
    const r = await larkDelete(cid);
    toast(r.ok ? r.msg || t("已删除") : t("没删成：{0}", r.msg), r.ok ? "info" : "bad");
    if (r.ok) onDeleted();
  };
  const preview = async (u: string) => {
    setDocs((m) => new Map(m).set(u, "loading"));
    try { const p = await larkDoc(u); setDocs((m) => new Map(m).set(u, p)); }
    catch (e) { setDocs((m) => new Map(m).set(u, { ok: false, msg: (e as ApiError).message })); }
  };

  return (
    <section class="nx-src-detail" aria-label={chat.name}>
      <header class="nx-src-dhead">
        <button type="button" class="nx-back nx-icon-btn" aria-label={t("返回会话列表")} onClick={onBack}>‹</button>
        <b class="nx-src-dtitle">{chat.name}</b>
        <span class="nx-dim">{t(chat.mode === "p2p" ? "单聊" : "群聊")}</span>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" title={t("删除会话（来新消息会浮现，读完自动消失）")} onClick={() => void del()}>{t("删除")}</button>
      </header>
      <div class="nx-src-scroll" ref={scroller}>
        {err && <div class="nx-alert" data-kind="error" role="alert">{t("消息加载失败：{0}", err)}</div>}
        {!loaded ? <ListSkeleton rows={5} variant="two" label={t("正在加载消息…")} />
          : !msgs.length && !err ? <div class="nx-state">{t("这个会话还没有消息")}</div>
          : msgs.map((m) => {
            const ds = feishuDocs(m.text || "");
            return (
              <div key={m.id} class="nx-src-msg" data-mine={m.mine ? "true" : undefined} data-pending={m.pending ? "true" : undefined} data-failed={m.failed ? "true" : undefined}>
                <div class="nx-src-who">{m.mine ? t("我") : m.sender || t("对方")}{larkTsMs(m.ts) ? ` · ${formatTime(larkTsMs(m.ts), "short")}` : ""}{m.pending ? ` · ${t("发送中…")}` : ""}{m.failed ? <span class="nx-src-err"> · {t("没发出去：{0}", m.failed)}</span> : null}</div>
                <div class="nx-src-bubble"><Md text={m.text || ""} /></div>
                {ds.length > 0 && <DocChips urls={ds} previews={docs} onPreview={(u) => void preview(u)} />}
              </div>
            );
          })}
      </div>
      <div class="nx-src-compose">
        {confirm !== null ? <ConfirmSend to={chat.name} text={confirm} busy={sending} onConfirm={() => void send()} onCancel={() => setConfirm(null)} />
          : (
            <div class="nx-src-compose-box">
              <textarea class="nx-textarea nx-src-input" rows={2} value={text} aria-label={t("回复 {0}", chat.name)} placeholder={t("回复（Enter 先确认再发送，Shift+Enter 换行）")}
                onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); ask(); } }} />
              <button type="button" class="nx-btn primary" data-act="send" disabled={!text.trim()} onClick={ask}>{t("发送…")}</button>
            </div>
          )}
      </div>
    </section>
  );
}

export function LarkTab() {
  const [chats, setChats] = useState<LarkChat[] | null>(null), [err, setErr] = useState("");
  const [filter, setFilter] = useState<ChatFilter>("all"), [q, setQ] = useState("");
  const [sel, setSel] = useState<string | null>(null), [digest, setDigest] = useState(false);
  const [meetings, setMeetings] = useState<Meeting[]>([]), [now, setNow] = useState(Date.now());
  const load = () => larkChats().then((c) => { setChats(c); setErr(""); }, (e) => setErr((e as Error).message || String(e)));
  useEffect(() => {
    void load();
    todayMeetings().then(setMeetings, () => { /* 没接日历 / lark-cli 不在：不出提醒卡 */ });
  }, []);
  usePoll(() => { void load(); setNow(Date.now()); }, 8000, []);
  usePoll(() => { todayMeetings().then(setMeetings, () => {}); }, 300_000, []);

  const list = filterChats(chats || [], filter, q), { pending, done } = splitChats(list);
  const cur = sel ? (chats || []).find((c) => c.chat_id === sel) || null : null;
  const open = (id: string) => { setSel(id); setDigest(false); };
  const del = async (c: LarkChat) => {
    const r = await larkDelete(c.chat_id);
    toast(r.ok ? r.msg || t("已删除") : t("没删成：{0}", r.msg), r.ok ? "info" : "bad");
    if (r.ok) { if (sel === c.chat_id) setSel(null); void load(); }
  };
  const hideRead = async () => {
    const r = await larkHideRead();
    toast(r.ok ? r.msg || t("已清除") : t("没清成：{0}", r.msg), r.ok ? "info" : "bad");
    if (r.ok) void load();
  };
  const hint = err ? (/enabled|未启用|lark-cli/i.test(err) || !chats ? t("飞书会话没载进来：{0}（没开飞书源的话，在设置里打开 connectors.lark）", err) : t("会话列表刷新失败：{0}", err)) : "";
  const detail = digest || !!cur;
  const splitRef = useRef<HTMLDivElement>(null);
  const srcW = effectivePaneWidth("sources");
  return (
    <div ref={splitRef} class="nx-src-split" style={`--nx-src-list-w:${srcW}px`} data-view={detail ? "detail" : "list"}>
      <aside class="nx-src-list" aria-label={t("飞书会话")}>
        <div class="nx-src-tools">
          <div class="nx-chips" role="group" aria-label={t("会话筛选")}>
            {(["all", "p2p", "group"] as ChatFilter[]).map((f) => <button key={f} type="button" class="nx-chip" data-on={filter === f ? "true" : undefined} aria-pressed={filter === f} onClick={() => setFilter(f)}>{t(f === "all" ? "全部" : f === "p2p" ? "单聊" : "群聊")}</button>)}
          </div>
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm" data-on={digest ? "true" : undefined} aria-pressed={digest} onClick={() => { setDigest(!digest); if (!digest) setSel(null); }}>{t("今日总结")}</button>
          <button type="button" class="nx-btn sm ghost" title={t("隐藏所有已读（来新消息自动浮回）")} onClick={() => void hideRead()}>{t("清除已读")}</button>
        </div>
        <input class="nx-search" type="search" value={q} placeholder={t("找会话：名字 / 最近一句")} aria-label={t("搜索飞书会话")} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        <MeetingCard list={upcomingMeetings(meetings, now)} />
        <div class="nx-src-rows">
          {hint && <div class="nx-state" data-state="error">{hint}</div>}
          {!chats && !err && <ListSkeleton rows={7} variant="two" label={t("正在载入会话…")} />}
          {chats && !list.length && <div class="nx-state">{t(chats.length ? "当前筛选没有会话" : "暂无飞书会话")}</div>}
          {pending.length > 0 && <><div class="nx-pane-sec">{t("待处理")} <span class="mono">{pending.length}</span></div>{pending.map((c) => <ChatRow key={c.chat_id} c={c} on={c.chat_id === sel} onOpen={() => open(c.chat_id)} onDelete={() => void del(c)} />)}</>}
          {done.length > 0 && <><div class="nx-pane-sec">{t("已处理")}</div>{done.map((c) => <ChatRow key={c.chat_id} c={c} on={c.chat_id === sel} onOpen={() => open(c.chat_id)} onDelete={() => void del(c)} />)}</>}
        </div>
      </aside>
      <SplitHandle
        pane="sources"
        side="left"
        label={t("调整会话列表宽度")}
        value={srcW}
        cssVar="--nx-src-list-w"
        targetRef={splitRef}
        className="nx-split-hide-760"
      />
      {digest ? (
        <section class="nx-src-detail" aria-label={t("今日总结")}>
          <header class="nx-src-dhead"><button type="button" class="nx-back nx-icon-btn" aria-label={t("返回会话列表")} onClick={() => setDigest(false)}>‹</button><b class="nx-src-dtitle">{t("今日总结 · 勾选进日报")}</b></header>
          <div class="nx-src-scroll"><DigestPanel /></div>
        </section>
      ) : cur ? (
        <ChatView key={cur.chat_id} chat={cur} onBack={() => setSel(null)} onDeleted={() => { setSel(null); void load(); }}
          onRead={() => setChats((cs) => cs && cs.map((c) => (c.chat_id === cur.chat_id && c.unread ? { ...c, unread: 0 } : c)))} />
      ) : (
        <section class="nx-src-detail nx-src-none"><div class="nx-state">{t("选择左侧会话开始查看消息")}</div></section>
      )}
    </div>
  );
}
