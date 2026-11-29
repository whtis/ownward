// POST /api/actions/choose 的实现：决策卡（带 options 的 Action）点了哪个。
// 两个入口共用这一条路：网页今日页的 /api/actions/choose（workbench.ts），和拍板类 Decision 的 POST /api/decisions/:id
// （kernel/approval/service.ts decide → signoff）。依赖方向：本模块 → actions.ts / notices.ts / verticals.ts / choice-handlers.ts（懒加载）；
// 不 import kernel/approval/service。
//
// 选项处理器（registerChoiceHandler）：Kernel 自己开的卡（流水线 / evolve / 任务失败 / 卡住）点了某个选项要真的去做那件事，
// 内置的那几个在 choice-handlers.ts（第一次作答时懒加载注册）。处理器没做成 → 卡不关、Decision 留 pending、原因原样回。
import { noticeService, noticeSource, noticeTime, type NoticeSource } from "./kernel/approval/notices.ts";
import type { Action } from "./actions.ts";

export type ChoiceResult = { ok: true; msg: string } | { ok: false; msg: string; status?: number };
export interface ChoiceCtx {
  /** 谁点的：web / lark / mobile 是人的入口；api / vertical 不是（evolve 上线门据此拒绝） */
  via: NoticeSource;
  /** 立刻把卡按 option:<选项> 关掉（幂等）。副作用函数自己会异步关卡（resolution = released 之类）时，先调这个占住「人选的」那条收尾 */
  settle(): void;
}
export type ChoiceHandler = (a: Action, option: string, ctx: ChoiceCtx) => Promise<ChoiceResult>;
interface Registered { match: (a: Action) => boolean; handler: ChoiceHandler; ownsNotice?: (a: Action, option: string) => boolean }

const handlers: Registered[] = [];
/** 注册一个选项处理器。match 认卡（按 id 前缀 / 来源）；ownsNotice = 这个选项的副作用函数自己记 notice（markReleased / retryPipeline），别记两遍。
 *  返回注销函数（测试用）。先注册的先认 */
export function registerChoiceHandler(match: (a: Action) => boolean, handler: ChoiceHandler, opts: { ownsNotice?: (a: Action, option: string) => boolean } = {}): () => void {
  const r: Registered = { match, handler, ...(opts.ownsNotice ? { ownsNotice: opts.ownsNotice } : {}) };
  handlers.push(r);
  return () => { const i = handlers.indexOf(r); if (i >= 0) handlers.splice(i, 1); };
}
let builtins: Promise<unknown> | null = null;
const loadBuiltins = () => (builtins ??= import("./choice-handlers.ts").then((m) => m.installBuiltinChoiceHandlers()).catch((e) => { builtins = null; throw e; }));

type ChooseDeps = { isVertical?: (source: string) => boolean; forward?: (source: string, payload: { actionId: string; option: string }) => Promise<Response | null>; builtins?: boolean };
type ChooseOut = { status: number; body: { ok: boolean; msg: string; noticeId?: string } };
// 幂等：同一张卡同一选项，做成过的第二次直接回第一次的结果；正在做的并发再点拿同一个 promise（不重复执行）。没做成的不记，人可以再点
const done = new Map<string, ChooseOut>(), inflight = new Map<string, Promise<ChooseOut>>();
const DONE_CAP = 200;
const keyOf = (id: string, option: string) => `${id}\u0000${option}`;

/** POST /api/actions/choose：决策卡点了哪个。顺序：先记 notice（人的决定先进记录）→ 有处理器就去做那件事 / 扩展的卡回调扩展 → 关卡。
 *  扩展没收下就 502、卡留着，notice 仍在（决定本身已经做了；再点同一项不会记第二条）。isVertical / forward / builtins 可注入（测试） */
export async function chooseActionOption(body: { id?: string; option?: string; source?: string }, deps: ChooseDeps = {}): Promise<ChooseOut> {
  const key = keyOf(String(body.id ?? ""), String(body.option ?? ""));
  const prior = done.get(key);
  if (prior) {
    // 做成过的卡已经关了；又开着 = 来源把它复活成新一轮（流水线又停下），这一轮要真做，不回旧结果
    const A = await import("./actions.ts"), cur = A.listActions(true).find((x) => x.id === body.id);
    if (!cur || (cur.state !== "open" && cur.state !== "snoozed" && cur.state !== "processing")) return prior;
    done.delete(key);
  }
  const running = inflight.get(key);
  if (running) return running;
  const p = chooseOnce(body, deps);
  inflight.set(key, p);
  try {
    const r = await p;
    if (r.status === 200) { done.set(key, r); if (done.size > DONE_CAP) done.delete(done.keys().next().value!); }
    return r;
  } finally { inflight.delete(key); }
}

async function chooseOnce(body: { id?: string; option?: string; source?: string }, deps: ChooseDeps): Promise<ChooseOut> {
  const A = await import("./actions.ts"), a = A.listActions(true).find((x) => x.id === body.id);
  if (!a || !Array.isArray(a.options) || !a.options.includes(String(body.option))) return { status: 400, body: { ok: false, msg: "这张卡没有这个选项" } };
  if (a.state === "resolved" || a.state === "dismissed") return { status: 409, body: { ok: false, msg: "这张卡已经处理过了" } };
  const option = String(body.option), taskId = a.ref?.task_id || null, via = noticeSource(body.source);
  if (deps.builtins !== false) { try { await loadBuiltins(); } catch (e) { return { status: 500, body: { ok: false, msg: `选项处理器没加载上：${e instanceof Error ? e.message : e}` } }; } }
  const h = handlers.find((x) => { try { return x.match(a); } catch { return false; } });
  let noticeId: string | undefined;
  if (!h?.ownsNotice?.(a, option)) {
    try { noticeId = noticeService().record({ id: `choice:${a.id}:${option}`, taskId, kind: "choice", source: via, text: `用户在 ${noticeTime(Date.now())} 在「${a.title}」上选了「${option}」` }).id; }
    catch (e) { return { status: 500, body: { ok: false, msg: `这个决定没记下来：${e instanceof Error ? e.message : e}` } }; }
  }
  const withNotice = (b: { ok: boolean; msg: string }) => ({ ...b, ...(noticeId ? { noticeId } : {}) });
  const settle = () => { A.resolveActionExact(a.id, `option:${option}`); };
  if (h) {
    let r: ChoiceResult;
    try { r = await h.handler(a, option, { via, settle }); }
    catch (e) { r = { ok: false, msg: `没做成：${e instanceof Error ? e.message : e}` }; }
    if (!r.ok) return { status: ("status" in r && r.status) || 409, body: withNotice({ ok: false, msg: r.msg }) };
    settle();
    return { status: 200, body: withNotice({ ok: true, msg: r.msg }) };
  }
  let forwarded = false;
  if (deps.isVertical?.(a.source)) {
    const r = deps.forward ? await deps.forward(a.source, { actionId: a.id, option }).catch(() => null) : null;
    forwarded = !!r && r.ok;
    if (!forwarded) return { status: 502, body: withNotice({ ok: false, msg: `扩展 ${a.source} 没收下这个决定（${r ? r.status : "没响应"}），卡片先留着` }) };
  }
  settle();
  return { status: 200, body: withNotice({ ok: true, msg: forwarded ? `已选「${option}」，已告诉扩展` : `已记录你的选择「${option}」` }) };
}

/** 测试用：清掉幂等缓存 */
export function resetChoiceMemo(): void { done.clear(); inflight.clear(); }
