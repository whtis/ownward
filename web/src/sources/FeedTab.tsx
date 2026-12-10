// 通知流：所有事件源的判断与投递记录（data/feed.jsonl）。一行 = 状态字形 · mono 时间 · 来源 8px 方块 + 一句话（[项目] 次级芯片）
// · 右侧「已通知 / 记录」三级灰；连续同一句折成一条 ×n，点开看各次时间（W8-B1，DESIGN §5 / §6 / §10 / §11）。
// 筛选 chips（全部 / 已通知 / 仅记录 + 各来源）；SSE feed 推来的新条目：人在列表顶上就直接并入，
// 滚下去看旧的时只计数，点「↑ N 条新事件」才并入并回到顶（同旧 web/app.js pushFeed）。
import { useEffect, useRef, useState } from "preact/hooks";
import { resolveFeedTarget } from "../notify/model.ts";
import { openFeedTarget } from "../notify/notify.ts";
import { t } from "../i18n.ts";
import { feed } from "../state.ts";
import { formatTime } from "../time.ts";
import { feedPage } from "./api.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { FeedGlyph } from "./bits.tsx";
import { feedAge, feedFlag, feedKey, feedLine, filterFeed, groupFeed, mergeFeed, newSince, sourceChips, srcLabel, srcMeta, type FeedFilter, type FeedGroup, type FeedKind } from "./feed-model.ts";
import type { FeedEntry } from "./types.ts";

const tr = (k: string, ...a: Array<string | number>) => t(k, ...a);
const when = (ts: string, now: number) => feedAge(ts, now, tr) || formatTime(ts, "short");

function Row({ g, fresh, now }: { g: FeedGroup; fresh: boolean; now: number }) {
  const [open, setOpen] = useState(false), [many, setMany] = useState(false);
  const e = g.first, n = g.all.length;
  const s = srcMeta(e.source), flag = feedFlag(e), target = resolveFeedTarget(e), link = target?.href || "", has = !!e.detail, line = feedLine(e);
  const words = line.parts.map((p, i) => (p.tag ? <span key={i} class="nx-feed-tag">{p.text}</span> : p.text));
  return (
    <li class="nx-feed-item" data-kind={e.kind} data-source={e.source} data-tone={line.tone || undefined} data-new={fresh ? "true" : undefined} data-open={open ? "true" : undefined}>
      <FeedGlyph tone={line.tone} />
      <span class="nx-feed-time mono" title={formatTime(e.ts)}>{when(e.ts, now)}</span>
      <span class="nx-feed-main">
        <span class="nx-feed-text">
          <i class="nx-feed-sq" style={`background:${s.color}`} title={t(srcLabel(e.source))} role="img" aria-label={t(srcLabel(e.source))} />
          {target?.kind === "internal"
            ? (
              <a
                href={link}
                onClick={(ev) => {
                  if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
                  ev.preventDefault();
                  openFeedTarget(target);
                }}
              >
                {words}
              </a>
            )
            : link ? <a href={link} target="_blank" rel="noopener">{words}</a> : words}
        </span>
        {line.sub && <span class="nx-feed-sub">{line.sub}</span>}
      </span>
      {n > 1 ? <button type="button" class="nx-chip mono nx-feed-n" aria-expanded={many} title={t("连续 {0} 次同一句：点开看各次时间", n)} onClick={() => setMany(!many)}>×{n}</button> : <span />}
      <span class="nx-feed-flag" data-on={flag.notified ? "true" : undefined}>{t(flag.text)}</span>
      {has ? <button type="button" class="nx-btn sm ghost nx-feed-more" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "收起" : "详情")}</button> : <span />}
      {has && open && <div class="nx-feed-detail">{e.detail}</div>}
      {many && (
        <ol class="nx-feed-times" aria-label={t("各次时间")}>
          {g.all.map((x) => <Occurrence key={feedKey(x)} e={x} />)}
        </ol>
      )}
    </li>
  );
}

/** 折叠组展开后的一次：各自的字形、时间、次级说明、链接与详情（被折进去的那几条也点得到，§1.10） */
function Occurrence({ e }: { e: FeedEntry }) {
  const [open, setOpen] = useState(false);
  const l = feedLine(e), target = resolveFeedTarget(e), link = target?.href || "";
  return (
    <li data-tone={l.tone || undefined}>
      <FeedGlyph tone={l.tone} />
      <span class="mono" title={formatTime(e.ts)}>{formatTime(e.ts, "short")}</span>
      <span class="nx-feed-sub">{l.sub}</span>
      {target?.kind === "internal"
        ? (
          <a
            class="nx-feed-occ-link"
            href={link}
            onClick={(ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
              ev.preventDefault();
              openFeedTarget(target);
            }}
          >
            {t("打开")}
          </a>
        )
        : link && <a class="nx-feed-occ-link" href={link} target="_blank" rel="noopener">{t("打开")}</a>}
      {e.detail && <button type="button" class="nx-btn sm ghost nx-feed-more" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "收起" : "详情")}</button>}
      {e.detail && open && <div class="nx-feed-detail">{e.detail}</div>}
    </li>
  );
}

export function FeedTab() {
  const [shown, setShown] = useState<FeedEntry[]>(() => feed.value as unknown as FeedEntry[]);
  const [freshKeys, setFreshKeys] = useState<string[]>([]);
  const [err, setErr] = useState(""), [loaded, setLoaded] = useState(false);
  const [f, setF] = useState<FeedFilter>({ kind: "all", sources: [] });
  const scroller = useRef<HTMLDivElement>(null);
  // 首屏多拉一些历史（全局 signal 只保留最近 200 条 SSE / 首屏 50 条）
  const pull = () => feedPage(200).then((list) => { setShown((cur) => mergeFeed(cur, list)); setErr(""); setLoaded(true); }, (e) => { setErr((e as Error).message || String(e)); setLoaded(true); });
  useEffect(() => { void pull(); }, []);
  // 相对时间（「3 分钟」）每分钟走一格
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(id); }, []);
  const latest = feed.value as unknown as FeedEntry[];
  const pending = newSince(shown, latest);
  const atTop = () => (scroller.current?.scrollTop ?? 0) <= 40;
  useEffect(() => {
    if (pending.length && atTop()) { setShown((cur) => mergeFeed(cur, pending)); setFreshKeys(pending.map(feedKey)); }
  }, [latest]);
  const takeNew = () => {
    setShown((cur) => mergeFeed(cur, pending)); setFreshKeys(pending.map(feedKey));
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const list = filterFeed(shown, f);
  const toggleSrc = (s: string) => setF({ ...f, sources: f.sources.includes(s) ? f.sources.filter((x) => x !== s) : [...f.sources, s] });
  const waiting = pending.length && !atTop() ? pending.length : 0;
  return (
    <div class="nx-feed">
      <div class="nx-chips nx-feed-filters" role="group" aria-label={t("通知筛选")}>
        {(["all", "notify", "log"] as FeedKind[]).map((k) => <button key={k} type="button" class="nx-chip" data-on={f.kind === k ? "true" : undefined} aria-pressed={f.kind === k} onClick={() => setF({ ...f, kind: k })}>{t(k === "all" ? "全部" : k === "notify" ? "已通知" : "仅记录")}</button>)}
        <span class="nx-feed-div" aria-hidden="true" />
        {sourceChips(shown).map((s) => <button key={s} type="button" class="nx-chip" data-source={s} data-on={f.sources.includes(s) ? "true" : undefined} aria-pressed={f.sources.includes(s)} onClick={() => toggleSrc(s)}><span class="nx-feed-sw" style={`background:${srcMeta(s).color}`} />{t(srcLabel(s))}</button>)}
        <span class="nx-spacer" />
        <span class="nx-dim mono">{t("{0} 条", list.length)}</span>
      </div>
      <div class="nx-feed-scroll" ref={scroller} onScroll={() => { if (pending.length && atTop()) takeNew(); }}>
        {waiting > 0 && <button type="button" class="nx-btn sm primary nx-feed-newbtn" onClick={takeNew}>{t("↑ {0} 条新事件", waiting)}</button>}
        {err && <div class="nx-state" data-state="error">{t("通知流暂时无法载入：{0}", err)} <button type="button" class="nx-btn sm" onClick={() => void pull()}>{t("重试")}</button></div>}
        {!list.length && !loaded && !err ? <ListSkeleton rows={8} label={t("正在载入…")} />
          : !list.length && !err ? <div class="nx-state">{t(shown.length ? "没有符合当前筛选的事件" : "今天还没有分流事件")}</div>
          : <ul class="nx-feed-list">{groupFeed(list).map((g) => <Row key={g.key} g={g} now={now} fresh={g.all.some((x) => freshKeys.includes(feedKey(x)))} />)}</ul>}
      </div>
    </div>
  );
}
