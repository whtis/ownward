// 设置 → 用量：会话 / token / 折算费用看板（GET /api/stats?days=7|30）。只看不限额。
// 每句话都要有下文（规则 9）：加载中、接口还没就绪（404）、读失败、这 N 天没用量各有一句；刷新时旧图半透明留着，不闪白。
// 图：每天 token（堆叠两段：输入含缓存 / 输出，图例 + 每柱悬停提示 + 表格视图）、按角色（横向条，最多 8 条，其余并成「其他」）。
// 颜色只用 /style.css 的 --chart-1 / --chart-2（亮暗各一组，validate_palette 过过），文字一律文字色。
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, getJSON } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate, mergeRoute, parseRoute, routeToSearch } from "../router.ts";
import { ageText, formatTime } from "../time.ts";
import { Panel } from "./bits.tsx";
import {
  barPath, costPartial, tokenSplit, coverageNote, dayLayout, fmtAxis, fmtCost, fmtCount, fmtTokens, foldRoles, isEmptyStats, normalizeStats, shortDay, showDayLabel, tokensOf,
  type RoleBar, type UsageDay, type UsageStats,
} from "./usage-model.ts";

const WINDOWS = [7, 30] as const;
type Win = (typeof WINDOWS)[number];
type Load = { state: "loading" } | { state: "ok"; data: UsageStats } | { state: "missing" } | { state: "error"; msg: string };

const KIND_LABEL: Record<string, string> = { task: "任务", "role-main": "角色主会话", "org-main": "Ownward 主会话", chat: "聊天", other: "其他" };
const kindLabel = (k: string) => t(KIND_LABEL[k] || k || "其他");
const roleLabel = (b: Pick<RoleBar, "name" | "roleId" | "folded" | "key">) =>
  b.key === "other" ? t("其他（{0} 个角色）", b.folded) : b.name || (b.roleId ? b.roleId : t("没角色（手工派发、聊天）"));
const tr = (k: string, ...a: (string | number)[]) => t(k, ...a);
/** 最后活动：24 小时内相对，再往前 MM-DD HH:mm（DESIGN §10） */
const whenText = (iso: string) => { const ms = Date.parse(iso); if (!Number.isFinite(ms)) return "—"; return Date.now() - ms < 86_400_000 ? ageText(ms, Date.now(), tr) : formatTime(ms, "short"); };
/** 跳到那件任务的地址：走 route.ts 的合并 + 序列化，不手拼 */
const taskHref = (taskId: string) => routeToSearch(mergeRoute(parseRoute(""), { tab: "work", item: taskId }));

export function UsageSection() {
  const [days, setDays] = useState<Win>(7);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [last, setLast] = useState<UsageStats | null>(null);   // 刷新时留着上一份画面（半透明），不闪白
  const seq = useRef(0);
  const fetchStats = async (d: Win) => {
    const my = ++seq.current;
    setLoad({ state: "loading" });
    try {
      const raw = await getJSON<unknown>(`/api/stats?days=${d}`);
      if (my !== seq.current) return;
      const data = normalizeStats(raw);
      if (!data) { setLoad({ state: "error", msg: t("统计接口回的不是用量数据") }); return; }
      setLast(data); setLoad({ state: "ok", data });
    } catch (e) {
      if (my !== seq.current) return;
      const err = e as ApiError;
      if (err instanceof ApiError && err.status === 404) { setLoad({ state: "missing" }); return; }
      setLoad({ state: "error", msg: err?.message || String(e) });
    }
  };
  useEffect(() => { void fetchStats(days); }, [days]);

  const data = load.state === "ok" ? load.data : null, shown = data || (load.state === "loading" ? last : null);
  return (
    <div class="nx-use">
      <div class="nx-use-bar">
        <div class="nx-use-win" role="group" aria-label={t("统计窗口")}>
          {WINDOWS.map((w) => (
            <button key={w} type="button" class="nx-use-win-b" aria-pressed={days === w} data-on={days === w ? "true" : undefined} onClick={() => setDays(w)}>{t("{0} 天", w)}</button>
          ))}
        </div>
        {shown && shown.from && <span class="nx-dim mono">{t("{0} 至 {1}", shown.from, shown.to)}</span>}
        <span class="nx-set-flex" />
        {load.state === "loading" ? <span class="nx-dim">{t("正在读取…")}</span>
          : data ? <span class="nx-dim">{t("更新于 {0}", formatTime(data.generatedAt, "time") || "—")}</span> : null}
        <button type="button" class="nx-btn sm ghost" disabled={load.state === "loading"} onClick={() => void fetchStats(days)}>{t("刷新")}</button>
      </div>
      {load.state === "missing" ? <UsageState kind="missing" retry={() => void fetchStats(days)} />
        : load.state === "error" ? <UsageState kind="error" msg={load.msg} retry={() => void fetchStats(days)} />
        : !shown ? <div class="nx-state" data-state="loading">{t("正在读取用量…")}</div>
        : <div class="nx-use-body" data-stale={load.state === "loading" ? "true" : undefined} aria-busy={load.state === "loading" ? "true" : undefined}>
          {isEmptyStats(shown) ? <div class="nx-state" data-state="empty">{t("这 {0} 天没有用量", shown.days || days)}</div> : <UsageBody s={shown} />}
        </div>}
    </div>
  );
}

function UsageState({ kind, msg, retry }: { kind: "missing" | "error"; msg?: string; retry: () => void }) {
  return (
    <div class="nx-state" data-state={kind === "missing" ? "missing" : "error"}>
      {kind === "missing" ? t("统计接口还没就绪（/api/stats 回 404）：daemon 升级到带统计的版本后这里就有数。") : t("读不到用量：{0}", msg || "")}
      {" "}<button type="button" class="nx-btn sm" onClick={retry}>{t("重试")}</button>
    </div>
  );
}

function UsageBody({ s }: { s: UsageStats }) {
  const tt = s.totals, cov = coverageNote(s.coverage), partial = costPartial(s.coverage), split = tokenSplit(tt, s.coverage);
  return (
    <>
      <div class="nx-use-tiles">
        <Tile label="token 合计" value={fmtTokens(tokensOf(tt))} sub={split ? t("直接输入 {0} · 缓存读写 {1} · 输出 {2}", fmtTokens(split.direct), fmtTokens(split.cache), fmtTokens(split.output)) : t("输入 {0} · 输出 {1}", fmtTokens(tt.inputTokens), fmtTokens(tt.outputTokens))} />
        <Tile label="折算费用" value={fmtCost(tt.costUsd)}
          sub={tt.costUsd === null ? t("没拿到费用数据") : partial ? t("按 API 价折算，只含 {0}/{1} 轮", fmtCount(s.coverage.turnsWithCost), fmtCount(s.coverage.turns)) : t("按 API 价折算，不是实付")} />
        <Tile label="轮次" value={fmtCount(tt.turns)} />
        <Tile label="会话" value={fmtCount(tt.sessions)} />
        <Tile label="任务" value={fmtCount(tt.tasks)} />
        {tt.consults > 0 && <Tile label="了解情况" value={fmtCount(tt.consults)} sub={t("主助手问角色")} />}
        <Tile label="派发" value={fmtCount(tt.dispatches)} sub={t("主会话开任务")} />
      </div>
      <DayChart days={s.byDay} />
      <RoleChart rows={s.byRole} />
      <div class="nx-use-cols">
        <Panel title="按模型">
          <SmallTable head={["模型", "轮次", "token", "折算"]} rows={s.byModel.map((m) => ({ key: m.model || "?", cells: [m.model ? <span class="mono">{m.model}</span> : t("未知（旧记录）"), fmtCount(m.turns), fmtTokens(tokensOf(m)), fmtCost(m.costUsd)] }))} empty="这段时间没有按模型的记录" />
        </Panel>
        <Panel title="按类型">
          <SmallTable head={["类型", "会话", "轮次", "token", "折算"]} rows={s.byKind.map((k) => ({ key: k.kind, cells: [kindLabel(k.kind), fmtCount(k.sessions), fmtCount(k.turns), fmtTokens(tokensOf(k)), fmtCost(k.costUsd)] }))} empty="这段时间没有按类型的记录" />
        </Panel>
      </div>
      <Panel title="用量最多的会话" desc="按 token 排，最多 10 个">
        <SmallTable head={["标题", "角色", "类型", "轮次", "token", "折算", "最后活动"]} nums={[3, 4, 5]}
          rows={s.topSessions.map((x) => ({ key: x.sessionId || x.taskId || x.title, cells: [
            x.taskId ? <a class="nx-use-link" href={taskHref(x.taskId)} title={x.taskId} onClick={(e) => { e.preventDefault(); navigate({ tab: "work", item: x.taskId }); }}>{x.title || t("(无标题)")}</a> : <span>{x.title || t("(无标题)")}</span>,
            x.roleName || "—", kindLabel(x.kind), fmtCount(x.turns), fmtTokens(tokensOf(x)), fmtCost(x.costUsd), whenText(x.lastAt),
          ] }))} empty="这段时间没有会话用量" />
      </Panel>
      {cov && (
        <p class="nx-use-note" data-kind="coverage">
          {cov.since
            ? t("有 {0}/{1} 轮是升级前的老记录，没有模型和费用明细；{2} 之后的才有。", fmtCount(cov.oldTurns), fmtCount(cov.turns), formatTime(cov.since, "short"))
            : t("这 {0} 轮全是升级前的老记录，没有模型和费用明细。", fmtCount(cov.turns))}
        </p>
      )}
    </>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return <div class="nx-use-tile"><span class="nx-use-tile-k">{t(label)}</span><b class="nx-use-tile-v">{value}</b>{sub && <span class="nx-use-tile-s">{sub}</span>}</div>;
}

type Row = { key: string; cells: ComponentChildren[] };
/** nums = 哪几列是数字（右对齐、tabular-nums）；默认除第一列外都是 */
function SmallTable({ head, rows, empty, nums }: { head: string[]; rows: Row[]; empty: string; nums?: number[] }) {
  if (!rows.length) return <div class="nx-dim">{t(empty)}</div>;
  const isNum = (i: number) => (nums ? nums.includes(i) : i > 0) ? "true" : undefined;
  return (
    <div class="nx-set-table-wrap">
      <table class="nx-use-table">
        <thead><tr>{head.map((h, i) => <th key={h} scope="col" data-num={isNum(i)}>{t(h)}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key}>{r.cells.map((c, i) => <td key={i} data-num={isNum(i)}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** 图表 / 表格视图切换（表格是图的可访问孪生：值不靠悬停才能读到） */
function ViewToggle({ table, set }: { table: boolean; set: (v: boolean) => void }) {
  return <button type="button" class="nx-btn sm ghost" aria-pressed={table} onClick={() => set(!table)}>{table ? t("看图") : t("看表格")}</button>;
}

/** 量容器宽度：图按真实像素画（viewBox 缩放会把字一起缩小）；没有 ResizeObserver / 量不到（测试环境）退回 640 */
function useWidth(fallback = 640) {
  const ref = useRef<HTMLDivElement>(null), [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const set = () => { const cw = el.clientWidth; if (cw > 0) setW(cw); };
    set();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(set); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function DayChart({ days }: { days: UsageDay[] }) {
  const [table, setTable] = useState(false), [hover, setHover] = useState<number | null>(null), [ref, width] = useWidth();
  const l = dayLayout(days, { width, height: 200 }), hd = hover !== null ? days[hover] : undefined, hc = hover !== null ? l.cols[hover] : undefined;
  return (
    <Panel title="每天 token" actions={<ViewToggle table={table} set={setTable} />}>
      <div class="nx-use-legend" aria-hidden={table ? "true" : undefined}>
        <span><i class="nx-use-sw" data-s="1" />{t("输入（含缓存）")}</span>
        <span><i class="nx-use-sw" data-s="2" />{t("输出")}</span>
      </div>
      {table ? (
        <div class="nx-set-table-wrap">
          <table class="nx-use-table">
            <thead><tr>{["日期", "输入（含缓存）", "其中缓存读", "其中缓存写", "输出", "轮次", "折算"].map((h, i) => <th key={h} scope="col" data-num={i ? "true" : undefined}>{t(h)}</th>)}</tr></thead>
            <tbody>{days.map((d) => (
              <tr key={d.day}><td class="mono">{d.day}</td>{[fmtTokens(d.inputTokens), fmtTokens(d.cacheReadTokens), fmtTokens(d.cacheCreateTokens), fmtTokens(d.outputTokens), fmtCount(d.turns), fmtCost(d.costUsd)].map((v, i) => <td key={i} data-num="true">{v}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : (
        <div class="nx-use-plot" ref={ref}>
          <svg class="nx-use-svg" width={l.width} height={l.height} role="img" aria-label={t("每天 token 柱状图，{0} 天", days.length)} data-hover={hover !== null ? "true" : undefined} onPointerLeave={() => setHover(null)}>
            {l.ticks.map((tk) => (
              <g key={tk.v}>
                <line class="nx-use-grid" x1={l.left} x2={l.left + l.plotW} y1={Math.round(tk.y) + 0.5} y2={Math.round(tk.y) + 0.5} />
                <text class="nx-use-axis" x={l.left - 6} y={tk.y} dy="0.32em" text-anchor="end">{fmtAxis(tk.v)}</text>
              </g>
            ))}
            {l.cols.map((c) => (
              <g key={c.day} class="nx-use-col" data-on={hover === c.index ? "true" : undefined}>
                {c.segs.map((sg) => <path key={sg.key} class={sg.key === "input" ? "nx-use-s1" : "nx-use-s2"} d={barPath(c.x, sg.y, c.w, sg.h, sg.round)} />)}
                {showDayLabel(l, c.index) && <text class="nx-use-axis" x={c.cx} y={l.baseY + 15} text-anchor="middle">{shortDay(c.day)}</text>}
                {/* 命中区 = 整格（比柱子大），键盘也能停：焦点和悬停给同一份提示 */}
                <rect class="nx-use-hit" x={c.slotX} y={l.top} width={c.slotW} height={l.plotH} tabIndex={0}
                  aria-label={t("{0}：输入 {1}，输出 {2}", c.day, fmtTokens(days[c.index]!.inputTokens), fmtTokens(days[c.index]!.outputTokens))}
                  onPointerEnter={() => setHover(c.index)} onFocus={() => setHover(c.index)} onBlur={() => setHover(null)} />
              </g>
            ))}
            <line class="nx-use-base" x1={l.left} x2={l.left + l.plotW} y1={l.baseY + 0.5} y2={l.baseY + 0.5} />
          </svg>
          {hd && hc && (
            <div class="nx-use-tip" aria-hidden="true" style={{ left: `${Math.min(Math.max(hc.cx, 90), l.width - 90)}px` }}>
              <div class="nx-use-tip-h mono">{hd.day}</div>
              <div><i class="nx-use-key" data-s="1" /><b>{fmtTokens(hd.inputTokens)}</b> {t("输入（含缓存）")}</div>
              {(hd.cacheReadTokens > 0 || hd.cacheCreateTokens > 0) && <div class="nx-use-tip-sub">{t("缓存读 {0} · 写 {1}", fmtTokens(hd.cacheReadTokens), fmtTokens(hd.cacheCreateTokens))}</div>}
              <div><i class="nx-use-key" data-s="2" /><b>{fmtTokens(hd.outputTokens)}</b> {t("输出")}</div>
              <div class="nx-use-tip-sub">{t("{0} 轮 · 折算 {1}", fmtCount(hd.turns), fmtCost(hd.costUsd))}</div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

function RoleChart({ rows }: { rows: UsageStats["byRole"] }) {
  const [table, setTable] = useState(false), [hover, setHover] = useState<string | null>(null);
  const bars = foldRoles(rows), max = Math.max(1, ...bars.map((b) => b.tokens));
  return (
    <Panel title="按角色" desc="按 token（输入 + 输出）排，最多 8 条，其余并成「其他」" actions={bars.length ? <ViewToggle table={table} set={setTable} /> : undefined}>
      {!bars.length ? <div class="nx-dim">{t("这段时间没有按角色的记录")}</div>
        : table ? (
          <SmallTable head={["角色", "任务", "轮次", "输入（含缓存）", "输出", "折算"]} empty="这段时间没有按角色的记录"
            rows={bars.map((b) => ({ key: b.key, cells: [roleLabel(b), fmtCount(b.tasks), fmtCount(b.turns), fmtTokens(b.inputTokens), fmtTokens(b.outputTokens), fmtCost(b.costUsd)] }))} />
        ) : (
          <ul class="nx-use-roles">
            {bars.map((b) => (
              <li key={b.key} class="nx-use-role" data-on={hover === b.key ? "true" : undefined} tabIndex={0}
                aria-label={t("{0}：{1} token，{2} 个任务，{3} 轮，折算 {4}", roleLabel(b), fmtTokens(b.tokens), b.tasks, b.turns, fmtCost(b.costUsd))}
                onPointerEnter={() => setHover(b.key)} onPointerLeave={() => setHover(null)} onFocus={() => setHover(b.key)} onBlur={() => setHover(null)}>
                <span class="nx-use-role-n" title={roleLabel(b)}>{roleLabel(b)}</span>
                <span class="nx-use-role-track">
                  <span class="nx-use-role-bar" style={{ width: `calc((100% - 64px) * ${(b.tokens / max).toFixed(4)})` }} />
                  <span class="nx-use-role-v">{fmtTokens(b.tokens)}</span>
                </span>
                {hover === b.key && (
                  <span class="nx-use-tip nx-use-tip-role" aria-hidden="true">
                    <span><b>{fmtTokens(b.inputTokens)}</b> {t("输入（含缓存）")}</span>
                    <span><b>{fmtTokens(b.outputTokens)}</b> {t("输出")}</span>
                    <span class="nx-use-tip-sub">{t("{0} 个任务 · {1} 轮 · 折算 {2}", b.tasks, fmtCount(b.turns), fmtCost(b.costUsd))}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
    </Panel>
  );
}
