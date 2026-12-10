// 过程（面板过程页）：一次只看一轮（‹ 上一轮 / 第 n 轮 / m / 下一轮 ›；点哪轮看哪轮，没点过看最新一轮，从上到下按时间）。
// 轮次分隔 mono 11 居中两侧发丝线；工具行 mono 12：动词 34px 定宽 600、路径省略、结果右对齐（✓ / ✗ / verify 字段）；
// 失败行整行 --danger-soft 并默认展开错误摘录；思考折成一行「思考 · 4 秒 ›」。
// 规则 12：连续工具调用折成一组（foldToolRuns），收起态只说跑到第几步、有没有出错；**有错的组默认展开**，出错数常驻标题。
// 一轮动辄几百次调用：默认只铺最后 150 项，点了才铺全（每条一个 <pre>，全铺会把节点数撑爆）。
import { useEffect, useRef, useState } from "preact/hooks";
import { countToolGroup, feedWindow, foldToolRuns, isToolError, partitionErrorGroup, toolDisplayName, toolRunSubtitle, type Msg } from "../conversation/fold.ts";
import { matchSegmentTurnEnd, segmentAlert, segmentSummary } from "../conversation/split.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import { t } from "../i18n.ts";
import { durationText, formatTime } from "../time.ts";
import type { DevMessages } from "../types.ts";
import { Md, MsgImages } from "./bits.tsx";

const SEG_ITEM_CAP = 150;
const oneLine = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const gap = (a?: string, b?: string) => { const ms = (Date.parse(b || "") || 0) - (Date.parse(a || "") || 0); return Number.isFinite(ms) && ms >= 1000 ? ms : 0; };

/** 工具行右侧的结果：只有明确证据才画 ✓ / ✗（verify、结构化 outcome 或旧日志非零 exit）；普通调用行与无 outcome 回包绝不画假绿勾 */
function toolResult(m: Msg): { text: string; tone: "ok" | "bad" | "none" } {
  const v = m.verify;
  if (v && typeof v.label === "string") return v.ok === true ? { text: `✓ ${v.label}`, tone: "ok" } : v.ok === false ? { text: `✗ ${v.label}`, tone: "bad" } : { text: `? ${v.label}`, tone: "none" };
  if (isToolError(m)) {
    if (m.outcome === "denied") return { text: "⛔", tone: "bad" };
    if (m.outcome === "partial") return { text: "⚠", tone: "bad" };
    return { text: "✗", tone: "bad" };
  }
  if (m.outcome === "ok") return { text: "✓", tone: "ok" };
  // 旧日志里 Codex 命令非零退出（正文带 (exit N)）但缺 outcome：绝不画绿勾
  if (m.name === "$" && /\(exit\s+(?!0\b)-?\d+\)\s*$/.test(String(m.text || ""))) return { text: "✗", tone: "bad" };
  return { text: "", tone: "none" };
}

function ToolRow({ m }: { m: Msg }) {
  const err = isToolError(m);
  // 出错的单条第一次出现时展开；人关上之后就不再自己弹开（state 跟着组件，key 是绝对下标）
  const [open, setOpen] = useState(err);
  const r = toolResult(m);
  const lines = String(m.text || "").split("\n");
  const label = err ? (m.toolName?.trim() || (m.name || "").replace(/^(⚠️|⛔)\s*/, "").trim() || "✗") : toolDisplayName(m);
  return (
    <div class="nx-tool" data-err={err ? "true" : undefined} data-open={open ? "true" : undefined}>
      <button type="button" class="nx-tool-main" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="nx-tool-k" title={label}>{label}</span>
        <span class="nx-tool-p">{oneLine(lines[0], 160)}</span>
        {r.text && <span class="nx-tool-r" data-tone={r.tone}>{r.text}</span>}
      </button>
      {open && (lines.length > 1 || err || m.images?.length) && <><pre class="nx-tool-body">{err ? m.text : lines.slice(1).join("\n")}</pre><MsgImages urls={m.images} /></>}
    </div>
  );
}

/** keys：组内每条在全量会话里的下标——展开态跟着消息走，不跟着位置走 */
function ToolGroup({ msgs, keys, live }: { msgs: Msg[]; keys: number[]; live: boolean }) {
  const errors = msgs.filter(isToolError).length;
  const userToggled = useRef(false);
  const [open, setOpen] = useState(errors > 0);
  const [expandedGaps, setExpandedGaps] = useState<Set<number>>(() => new Set());
  // 规则 12：运行中首次出现错误时自动展开；一旦用户手动收起/展开则尊重用户选择，不再被新事件强行掀开
  useEffect(() => {
    if (errors > 0 && !userToggled.current) setOpen(true);
  }, [errors]);
  const toggleGroup = () => { userToggled.current = true; setOpen(!open); };
  const toggleGap = (offset: number) => {
    setExpandedGaps((prev) => {
      const next = new Set(prev);
      if (next.has(offset)) next.delete(offset); else next.add(offset);
      return next;
    });
  };
  const { count, hasCallIds } = countToolGroup(msgs);
  const headText = live
    ? (hasCallIds ? t("正在执行 · 第 {0} 次调用", count) : t("正在执行 · 工具记录 {0} 条", count))
    : (hasCallIds ? t("{0} 次调用", count) : t("工具记录 {0} 条", count));
  const useErrorPartition = open && errors > 0 && msgs.length > 6;
  const chunks = useErrorPartition ? partitionErrorGroup(msgs) : null;
  const gapLabel = (pos: "before" | "between" | "after", n: number) =>
    pos === "before" ? t("前 {0} 条记录 · 展开", n) : pos === "after" ? t("后 {0} 条记录 · 展开", n) : t("中间 {0} 条记录 · 展开", n);
  return (
    <div class="nx-tool-group" data-err={errors ? "true" : undefined} data-open={open ? "true" : undefined}>
      <button type="button" class="nx-tool-main" aria-expanded={open} onClick={toggleGroup}>
        <span class="nx-tool-k">{live ? "⚙" : "›"}</span>
        <span class="nx-tool-p"><b>{headText}</b> · {toolRunSubtitle(msgs, live)}</span>
        <span class="nx-tool-r" data-tone={errors ? "bad" : "none"}>{errors ? t("⚠ {0} 出错", errors) : open ? "⌄" : "›"}</span>
      </button>
      {open && (
        <div class="nx-tool-group-body">
          {chunks
            ? chunks.map((ch) => ch.kind === "item"
              ? <ToolRow key={keys[ch.offset]} m={ch.msg} />
              : expandedGaps.has(ch.offset)
                ? ch.msgs.map((m, j) => <ToolRow key={keys[ch.offset + j]} m={m} />)
                : (
                  <button
                    key={`gap-${keys[ch.offset]}`}
                    type="button"
                    class="nx-tool-fold-gap"
                    data-gap-pos={ch.position}
                    onClick={() => toggleGap(ch.offset)}
                  >
                    {gapLabel(ch.position, ch.msgs.length)}
                  </button>
                ))
            : msgs.map((m, i) => <ToolRow key={keys[i]} m={m} />)}
        </div>
      )}
    </div>
  );
}

function Think({ m, next }: { m: Msg; next?: Msg }) {
  const [open, setOpen] = useState(false);
  const ms = gap(m.ts, next?.ts);
  return (
    <div class="nx-tool nx-think" data-open={open ? "true" : undefined}>
      <button type="button" class="nx-tool-main" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="nx-tool-k">{t("思考")}</span>
        <span class="nx-tool-p">{ms ? durationText(ms, t) : oneLine(m.text, 90)}{ms ? ` · ${t(open ? "收起" : "展开")}` : ""}</span>
        <span class="nx-tool-r" data-tone="none">{open ? "⌄" : "›"}</span>
      </button>
      {open && <div class="nx-think-body">{m.text}</div>}
    </div>
  );
}

function Item({ m, next }: { m: Msg; next?: Msg }) {
  if (m.role === "tool") return <ToolRow m={m} />;
  if (m.role === "thinking") return <Think m={m} next={next} />;
  if (m.role === "assistant") return <div class="nx-proc-say"><Md text={m.text || ""} /></div>;
  // 决定回传（P1.3）：「已告诉 agent：…」——人的决定已经带进这一轮，单独一行带图标，不混在普通系统文本里
  if (m.role === "system" && m.name === "decision") return (
    <div class="nx-proc-decision" data-name="decision">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 8.5 6 12l7.5-8" /></svg>
      <span>{m.text}</span>
    </div>
  );
  return <div class="nx-proc-sys" data-name={m.name || ""}>{m.text}</div>;
}

export function ProcessView({ model, dev, k, onPick, compact, foot }: { model: ConvModel; dev: DevMessages; k: number; onPick: (turnKey: number) => void; compact?: boolean; foot?: string }) {
  const [full, setFull] = useState<Set<number>>(new Set());
  const segs = model.segs;
  if (!segs.length || k < 0) return <div class="nx-state">{t("还没有过程记录")}</div>;
  const s = segs[k], msgs = model.msgs, key = s.start + model.base;
  const ui = s.main.find((i) => msgs[i].role === "user");
  // 服务端省掉了更早的消息时，第一段多半是上一轮的尾巴，不是「会话开始」
  const title = ui !== undefined ? oneLine(msgs[ui].text, 120) : (dev.omitted || 0) && k === 0 ? t("（更早的内容）") : t("会话开始");
  const sum = segmentSummary(s, msgs);
  const list = s.process.map((i) => msgs[i]);
  const items = foldToolRuns(list);
  const { hidden, items: shown } = full.has(key) ? { hidden: 0, items } : feedWindow(items, SEG_ITEM_CAP);
  const isLatest = k === segs.length - 1;
  const live = s.running;
  const all = [...s.main, ...s.process], endI = all.length ? Math.max(...all) : s.start;
  const span = [formatTime(msgs[s.start]?.ts, "time"), live ? "" : formatTime(msgs[endI]?.ts, "time")].filter(Boolean).join("–");
  const turnEnd = matchSegmentTurnEnd(msgs, segs, k, dev.turnEnds);
  const alert = segmentAlert({ seg: s, msgs, turnEnd });
  const endLabel = live ? t("进行中") : alert ? t(alert.label) : t("已结束");
  const countLabel = sum.tools ? (sum.hasCallIds ? t("{0} 次调用", sum.toolCalls) : t("工具记录 {0} 条", sum.tools)) : "";
  const status = live ? endLabel : [countLabel, durationText(sum.durationMs, t), endLabel].filter(Boolean).join(" · ");
  const sepTone = live ? "run" : alert?.tone === "bad" ? "bad" : alert?.tone === "warn" ? "warn" : "ok";
  return (
    <section class="nx-process" data-compact={compact ? "true" : undefined} data-running={live ? "true" : undefined}>
      <nav class="nx-turn-nav" aria-label={t("切换轮次")}>
        <button type="button" class="nx-btn sm ghost" disabled={k <= 0} onClick={() => onPick(segs[k - 1].start + model.base)}>{t("‹ 上一轮")}</button>
        <span class="nx-turn-pos mono">{t("第 {0} 轮 / {1}", k + 1, segs.length)}{span ? ` · ${span}` : ""}</span>
        <button type="button" class="nx-btn sm ghost" disabled={isLatest} onClick={() => onPick(segs[k + 1].start + model.base)}>{t("下一轮 ›")}</button>
      </nav>
      <div class="nx-turn-sep mono" data-st={sepTone}>
        <span>{status}{s.errors > 0 && <span class="nx-err"> · ⚠ {t("{0} 出错", s.errors)}</span>}</span>
      </div>
      <div class="nx-turn-q mono" title={title}>{title}</div>
      {isLatest && dev.plan?.length ? (
        <ol class="nx-plan">{dev.plan.map((p, i) => <li key={i} data-st={p.status}><span aria-hidden="true">{p.status === "completed" ? "☑" : p.status === "in_progress" ? "▶" : "☐"}</span>{p.text}</li>)}</ol>
      ) : null}
      <div class="nx-turn-body">
        {hidden > 0 && <button type="button" class="nx-btn sm ghost" onClick={() => setFull(new Set([...full, key]))}>{t("显示这一段更早的 {0} 项", hidden)}</button>}
        {shown.map((it) => {
          const abs = s.process[it.index] + model.base;
          return it.msgs ? <ToolGroup key={`g${abs}`} msgs={it.msgs} keys={it.msgs.map((_, j) => s.process[it.index + j] + model.base)} live={live && it === items[items.length - 1]} /> : <Item key={abs} m={it.msg} next={msgs[s.process[it.index] + 1]} />;
        })}
        {!list.length && <div class="nx-state">{t("这一段没有过程")}</div>}
      </div>
      {foot && <div class="nx-proc-foot mono">{foot}</div>}
    </section>
  );
}
