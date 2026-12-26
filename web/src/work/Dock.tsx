// 请求坞（DESIGN.md §6「请求坞」/ §9）：所有「需要你」的输入请求长一个样——一个坞，接管输入框位置，对话里不再渲染审批卡。
// 这件事当前唯一待处理的 Decision（会话 DTO pending[] 按 at 最早的那条）；排队的其它项只在脚注报个数。
// 三段：要做什么（等宽原文）· 为什么问你（策略判定 + 记住哪类 + 预审）· 三个键（允许一次 ⏎ / 本任务 / 拒绝 esc）+ 更多 ▾（2 小时 / 总是）。
// 作答只有一个口子：POST /api/decisions/:id（state/decisions.ts submitDecision，规则 13）；阶段（提交中 / 已定 / 出错重试）沿用 cardPhases，
// 409 DECISION_ALREADY_SETTLED 照实显示「已在别处处理」。decisionId 为空（判定链没过）只能等，给去旧工作台的路。
// 键盘：坞出现时焦点落在「允许一次」；焦点在坞内 Enter = 允许一次、Esc = 拒绝（按钮 / 输入框上让浏览器自己来）；决定后焦点回输入框。
// 手机（≤640）：底部卡（圆角 18 18 0 0、抓手、阴影、44 高三键）、没有「更多」、脚注写「手机上没有总是允许」。
// W7：拍板（kind=signoff，带选项的决策卡）也进坞——头部「需要你拍板：…」、为什么问你 = 来源给的理由、键 = 每个选项一个 +「搁置」；
// 它们不在会话 pending[] 里，从 GET /api/decisions?state=pending 补进来。/api/state.approval.oneAtATime=false 时这件事的 pending 全叠着画。
// 头部右侧的预审芯片、「为什么问你」末尾的「Codex 预审：…」只在 Decision 带 precheck 时画（只是参考）；脚注「已通知手机 · HH:mm」看 notified。
import { signal } from "@preact/signals";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { firstPendingFor, phaseOf, resetPhase, signoffsFor, submitDecision } from "../state/decisions.ts";
import { session } from "../state/session.ts";
import { approvalOneAtATime } from "../state.ts";
import { ageText, formatTime } from "../time.ts";
import type { DecisionView, PendingItem } from "../types.ts";
import { DecisionGuard, DecisionKeys, pressKey } from "./DecisionKeys.tsx";
import { dockFootnote, dockKeys, dockQueue, dockTitle, isLongBody, keyTarget, notifiedText, pendingBody, pendingFromDecision, pendingKind, precheckChip, questionOf, riskChip, settledText, whyText, type CardPhase } from "./decision-model.ts";
// dock.css 由 work/WorkPage.tsx 静态带进 main.css：Dock 同时被 main 与面板 chunk 引用，会被打包器提成共享 chunk，
// 跟着进共享 chunk 的 CSS 没有任何 js / html 引用、浏览器不会加载（release 的 build.test 也不许出现 chunk-*.css）

/** 手机形态（≤640，与壳的底栏同一断点）。导出成 signal：冒烟测试直接拨 */
const mq = typeof matchMedia === "function" ? matchMedia("(max-width: 640px)") : null;
export const dockMobile = signal<boolean>(mq ? mq.matches : false);
mq?.addEventListener?.("change", (e) => { dockMobile.value = e.matches; });

const ago = (at: string) => { const ms = Date.parse(at); return Number.isFinite(ms) && Date.now() - ms < 60_000 ? t("刚刚") : ageText(at, Date.now(), t); };
/** 等待时长：按 ageText 的粒度（「26m 前」→「等待 26m」） */
const waited = (at?: string) => { if (!at) return ""; const a = ageText(at, Date.now(), t); return a ? t("等待 {0}", a.replace(/\s*前$/, "").replace(/\s*ago$/, "")) : ""; };

const COMPOSER = ".nx-composer .nx-input, .nx-composer textarea";
/** 决定之后焦点回输入框（下一帧：C 的 Composer 要等 pending 清空才解禁） */
export function focusComposer() {
  // 队列里还有下一条（坞还在）就不动：焦点已经在下一条的「允许一次」上
  setTimeout(() => { if (!document.querySelector(".nx-dock")) document.querySelector<HTMLElement>(COMPOSER)?.focus({ preventScroll: true }); }, 0);
}
/** 「等你批准 N 项」那行点了：焦点落到坞的「允许一次」（没有就第一个能点的） */
export function scrollToFirstDecision(): boolean {
  const el = document.querySelector<HTMLElement>(".nx-dock");
  if (!el) return false;
  el.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  (el.querySelector<HTMLElement>('[data-act="allow"]:not(:disabled)') || el.querySelector<HTMLElement>("button:not(:disabled), input"))?.focus({ preventScroll: true });
  return true;
}

const Lock = () => <svg class="nx-dock-ic" viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2" /><path d="M7 9V6.5a3 3 0 0 1 6 0V9" /></svg>;

function Settled({ ph }: { ph: Extract<CardPhase, { k: "settled" }> }) {
  return <div class="nx-dock-done" role="status">{settledText(ph, ago(ph.at), t)}{ph.answer && ph.choice !== "allow" ? <span class="nx-dim"> 「{ph.answer}」</span> : null}</div>;
}
function ErrLine({ ph, id }: { ph: CardPhase; id: string }) {
  if (ph.k !== "error") return null;
  return <div class="nx-dock-err" role="alert">{t("没答上：{0}", ph.msg)} <button type="button" class="nx-link" onClick={() => resetPhase(id)}>{t("知道了")}</button></div>;
}

/** 头部：锁 + 「需要你批准：运行命令」+ 等待时长 + 右侧风险芯片 / 预审芯片 */
function Head({ p, mobile }: { p: PendingItem; mobile: boolean }) {
  const [k, ...args] = dockTitle(p), risk = riskChip(p), pre = precheckChip(p.precheck), w = waited(p.at);
  return (
    <div class="nx-dock-head">
      <Lock />
      <b class="nx-dock-title">{t(k, ...args)}</b>
      {!mobile && w && <><span class="nx-dim" aria-hidden="true">·</span><span class="nx-dock-wait">{w}</span></>}
      <span class="nx-dock-spacer" />
      {risk && <span class="nx-dock-chip" data-level={risk.level}>{t(risk.label)}</span>}
      {pre && <span class="nx-dock-chip" data-level={pre.level === "fail" ? "high" : pre.level === "mid" ? undefined : pre.level} data-precheck={pre.level} title={p.precheck && "error" in p.precheck ? p.precheck.error : undefined}>{t(pre.label)}</span>}
    </div>
  );
}

/** 判定链还没过（decisionId 为空）：不能答——会话每 2s 跟一次，判完就换成真坞。不退回旧的 dev 审批接口（规则 13；旧 web 在 V3 删掉，也不再给去旧工作台的路） */
function Judging({ p, mobile }: { p: PendingItem; mobile: boolean }) {
  return (
    <section class="nx-dock" data-kind={pendingKind(p)} data-phase="judging" data-mobile={mobile || undefined} aria-label={t("需要你")}>
      {mobile && <span class="nx-dock-grip" aria-hidden="true" />}
      <Head p={p} mobile={mobile} />
      <div class="nx-dock-body">
        {p.brief && <pre class="nx-dock-brief">{p.brief}</pre>}
        <div class="nx-dock-foot">
          <span class="nx-dock-note">{t("正在判定…（审批链还没给出结论，判完就能在这里答）")}</span>
        </div>
      </div>
    </section>
  );
}

/** 脚注一行：灰掉的档位为什么灰 / 队列计数 /「已通知手机 · HH:mm」 */
function Foot({ notes, p }: { notes: string[]; p: PendingItem }) {
  const n = notifiedText(p.notified, (iso) => formatTime(iso, "time"), t), all = n ? [...notes, n] : notes;
  if (!all.length) return null;
  return <div class="nx-dock-foot">{all.map((x, i) => <span key={i} class="nx-dock-note" data-notified={x === n || undefined}>{i > 0 && <span class="nx-dim" aria-hidden="true">· </span>}{x}</span>)}</div>;
}

/** 拍板：标题已在头部；正文只有「为什么问你」（来源的理由），键是选项 +「搁置」 */
function Signoff({ p, id, rest, mobile, onDecided }: { p: PendingItem; id: string; rest: number; mobile: boolean; onDecided?: (phase: CardPhase) => void }) {
  const ph = phaseOf(id), why = whyText(p, t);
  return (
    <>
      {why && <div class="nx-dock-body"><div class="nx-dock-why"><b>{t("为什么问你：")}</b>{why}</div></div>}
      <div class="nx-dock-acts">{ph.k === "settled" ? <Settled ph={ph} /> : <DecisionKeys decision={p} hints={!mobile} mobile={mobile} onDone={onDecided} />}</div>
      <ErrLine ph={ph} id={id} />
      <Foot notes={dockFootnote("none", rest, { mobile, kind: "signoff" }, t)} p={p} />
    </>
  );
}

function Approval({ p, id, rest, mobile, onDecided }: { p: PendingItem; id: string; rest: number; mobile: boolean; onDecided?: (phase: CardPhase) => void }) {
  const guard = useContext(DecisionGuard);
  const ph = phaseOf(id), busy = ph.k === "submitting";
  const body = pendingBody(p), long = isLongBody(body);
  const [open, setOpen] = useState(!long), [more, setMore] = useState(false);
  const target = keyTarget(p)!, keys = dockKeys(target.limit, { mobile });
  const why = whyText(p, t), notes = dockFootnote(target.limit, rest, { mobile, kind: target.kind }, t);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more) return;
    const off = (e: MouseEvent) => { if (!moreRef.current?.contains(e.target as Node)) setMore(false); };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [more]);
  return (
    <>
      <div class="nx-dock-body">
        {body && <pre class="nx-dock-cmd" data-open={open ? "true" : undefined}>{target.kind === "bash" ? `$ ${body}` : body}</pre>}
        {long && <button type="button" class="nx-link nx-dock-more-body" onClick={() => setOpen(!open)}>{t(open ? "收起" : "展开全部")}</button>}
        {why && <div class="nx-dock-why"><b>{t("为什么问你：")}</b>{why}</div>}
      </div>
      {ph.k === "settled" ? <div class="nx-dock-acts"><Settled ph={ph} /></div> : (
        <div class="nx-dock-acts">
          <DecisionKeys decision={p} hints={!mobile} mobile={mobile} onDone={onDecided} />
          {!mobile && keys.more.length > 0 && (
            <div class="nx-dock-more" ref={moreRef}>
              <button type="button" class="nx-btn ghost" data-act="more" disabled={busy} aria-haspopup="menu" aria-expanded={more} onClick={() => setMore(!more)}>{t("更多")} ▾</button>
              {more && (
                <div class="nx-dock-menu" role="menu" aria-label={t("记住更久")}>
                  {keys.more.map((k) => (
                    <button key={k.act} type="button" role="menuitem" class="nx-dock-menu-item" data-act={k.act} disabled={busy || k.disabled} title={k.why ? t(k.why) : undefined}
                      onClick={() => { setMore(false); void pressKey(id, k, onDecided, guard); }}>
                      <span>{t(k.label)}</span>{k.why && <span class="nx-dock-menu-why">{t(k.why)}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <ErrLine ph={ph} id={id} />
      <Foot notes={notes} p={p} />
    </>
  );
}

function Question({ p, id, rest, mobile, onDecided }: { p: PendingItem; id: string; rest: number; mobile: boolean; onDecided?: (phase: CardPhase) => void }) {
  const guard = useContext(DecisionGuard);
  const ph = phaseOf(id), busy = ph.k === "submitting";
  const q = questionOf(p);
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const answer = (a: string) => { if (a.trim()) void submitDecision(id, "answer", { answer: a.trim() }, guard).then(onDecided); };
  const notes = dockFootnote("none", rest, { mobile, kind: "question" }, t);
  return (
    <>
      <div class="nx-dock-body">
        <div class="nx-dock-q">{q.question}{q.multiSelect && <span class="nx-dim"> · {t("可多选")}</span>}</div>
        {q.options.length > 0 && (
          <div class="nx-dock-opts" role={q.multiSelect ? "group" : undefined} aria-label={t("选项")}>
            {q.options.map((o) => {
              const on = picked.includes(o.label);
              return (
                <button key={o.label} type="button" class="nx-dock-opt" disabled={busy || ph.k === "settled"} aria-pressed={q.multiSelect ? on : undefined} data-on={on ? "true" : undefined}
                  onClick={() => q.multiSelect ? setPicked(on ? picked.filter((x) => x !== o.label) : [...picked, o.label]) : answer(o.label)}>
                  {q.multiSelect && <span class="nx-dock-box" aria-hidden="true">{on ? "☑" : "☐"}</span>}
                  <span class="nx-dock-opt-l">{o.label}</span>{o.description && <span class="nx-dock-opt-d">{o.description}</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {ph.k === "settled" ? <div class="nx-dock-acts"><Settled ph={ph} /></div> : (
        <div class="nx-dock-acts" data-kind="question">
          <input class="nx-dock-answer" type="text" value={text} disabled={busy} placeholder={t(q.options.length ? "或自定义答复…" : "答复内容…")} aria-label={t("自定义答复")}
            onInput={(e) => setText((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); if (text.trim()) answer(text); else if (q.multiSelect && picked.length) answer(picked.join("、")); } }} />
          <button type="button" class="nx-btn primary" data-act="answer" disabled={busy || (!text.trim() && !(q.multiSelect && picked.length))}
            onClick={() => text.trim() ? answer(text) : answer(picked.join("、"))}>
            {busy && ph.k === "submitting" && ph.choice === "answer" ? t("提交中…") : t("回答")}{q.multiSelect && picked.length && !text.trim() ? ` (${picked.length})` : ""}{!mobile && <kbd class="nx-kbd" aria-hidden="true">⏎</kbd>}
          </button>
          <button type="button" class="nx-btn ghost" data-act="deny" disabled={busy} title={t("不回答，告诉 agent 你跳过了这个问题")} onClick={() => void submitDecision(id, "deny", { answer: text }, guard).then(onDecided)}>{t("跳过")}{!mobile && <kbd class="nx-kbd" aria-hidden="true">esc</kbd>}</button>
        </div>
      )}
      <ErrLine ph={ph} id={id} />
      <Foot notes={notes} p={p} />
    </>
  );
}

/** 这件事（会话 id）的请求坞：没有待处理的就什么都不画。C 的 Item 把它放在对话与输入框之间。
 *  待处理 = 会话 DTO 的 pending[]（Runner 审批 / 提问）+ 这件事的 pending 拍板（GET /api/decisions）。
 *  oneAtATime（缺省）：按 at 最早的一条画坞、其余只报个数；关掉时全部叠着画、各自带键 */
export function Dock({ sessionId, decisions, onDecided }: (
  { sessionId: string; decisions?: never } | { sessionId?: never; decisions: DecisionView[] }
) & { onDecided?: (phase: CardPhase) => void }) {
  const sv = session.value;
  // 助手只复用原话题的 Decision 队列，不能拼进共享 Runner 会话中其他轮的请求。
  const runner: PendingItem[] = sessionId && sv && sv.id === sessionId && sv.dev ? sv.dev.pending || [] : [];
  const extraSource = decisions ?? signoffsFor(sessionId);
  const pending = [...runner, ...extraSource.filter((d) => !runner.some((p) => p.decisionId === d.id)).map(pendingFromDecision)];
  const mobile = dockMobile.value;
  if (!approvalOneAtATime() && pending.length > 1) {
    const sorted = [...pending].sort((a, b) => (Date.parse(a.at || "") || 0) - (Date.parse(b.at || "") || 0));
    return <div class="nx-dock-stack">{sorted.map((p, i) => <DockCard key={p.decisionId || p.requestId || i} p={p} rest={0} mobile={mobile} focus={i === 0} onDecided={onDecided} />)}</div>;
  }
  const { current, rest } = dockQueue(pending);
  if (!current) return null;
  return <DockCard key="one" p={current} rest={rest} mobile={mobile} focus onDecided={onDecided} />;
}

/** 一张坞：一条 Decision 的三段 + 键盘（Enter 允许一次 / Esc 拒绝·跳过·搁置）。focus：出现 / 换到下一条时焦点落到第一个键 */
function DockCard({ p: current, rest, mobile, focus, onDecided }: { p: PendingItem; rest: number; mobile: boolean; focus: boolean; onDecided?: (phase: CardPhase) => void }) {
  const guard = useContext(DecisionGuard);
  const id = current.decisionId || "";
  const ph = id ? phaseOf(id) : null;
  const ref = useRef<HTMLElement>(null);
  const decided = useRef(false);
  // 坞出现 / 换到队列里下一条：焦点落到「允许一次」（提问：答复框；拍板：第一个选项）
  useEffect(() => {
    if (!id || !focus) return;
    const el = ref.current; if (!el) return;
    (el.querySelector<HTMLElement>('[data-act="allow"]:not(:disabled)') || el.querySelector<HTMLElement>(".nx-dock-answer") || el.querySelector<HTMLElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, [id]);
  // 你答了这条（settled by you）：坞被会话收走时焦点回输入框
  if (ph?.k === "settled" && ph.by === "you") decided.current = true;
  useEffect(() => () => { if (decided.current) { decided.current = false; focusComposer(); } }, [id]);
  if (!id) return <Judging p={current} mobile={mobile} />;
  const kind = pendingKind(current);
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const tgt = e.target as HTMLElement;
    const inField = tgt instanceof HTMLInputElement || tgt instanceof HTMLTextAreaElement || tgt instanceof HTMLSelectElement;
    const cur = phaseOf(id);
    if (cur.k === "submitting" || cur.k === "settled") return;
    if (e.key === "Escape") {
      e.preventDefault(); e.stopPropagation();
      void submitDecision(id, "deny", {}, guard).then(onDecided);
      return;
    }
    // Enter = 允许一次；输入框里（提问答复）和按钮 / 链接上让浏览器自己来（焦点在「本任务」上按 Enter 是点按，不是快捷键）；拍板没有「允许」
    if (e.key === "Enter" && !inField && tgt.tagName !== "BUTTON" && tgt.tagName !== "A" && kind !== "question" && kind !== "signoff") {
      e.preventDefault(); e.stopPropagation();
      void submitDecision(id, "allow", {}, guard).then(onDecided);
    }
  };
  return (
    <section ref={ref} class="nx-dock" data-kind={kind} data-phase={ph?.k} data-decision-id={id} data-mobile={mobile || undefined} tabIndex={-1}
      aria-label={t(...dockTitle(current))} onKeyDown={onKey}>
      {mobile && <span class="nx-dock-grip" aria-hidden="true" />}
      <Head p={current} mobile={mobile} />
      {kind === "question" ? <Question key={id} p={current} id={id} rest={rest} mobile={mobile} onDecided={onDecided} />
        : kind === "signoff" ? <Signoff key={id} p={current} id={id} rest={rest} mobile={mobile} onDecided={onDecided} />
        : <Approval key={id} p={current} id={id} rest={rest} mobile={mobile} onDecided={onDecided} />}
    </section>
  );
}

/** 输入框要不要降级（C 块 Composer 用）：这件事有待处理 Decision，或会话 DTO 里还挂着 pending */
export function dockBusy(sessionId: string): boolean {
  if (!sessionId) return false;
  if (firstPendingFor(sessionId)) return true;
  const dev = session.value?.id === sessionId ? session.value.dev : null;
  return (dev?.pending || []).length > 0;
}
