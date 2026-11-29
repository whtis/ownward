// 流水线引擎（V3 P3.1）：路线写在脚本里（prompts/pipelines/coding.js），引擎负责「重放」它。
//
// 可重放：daemon 每 10 秒 sweep 一次，每次都把脚本从头跑一遍。脚本里的 run(段) 碰到记录里已经跑完的那一次，
// 直接返回那一次的结构化结果；碰到还没跑的，就抛一个停住信号，带上「下一步要发什么」——runner 据此先落盘 run
// （含 mutationId）再发，崩溃后按 mutationId 接着等不重发。引擎不常驻、不保存脚本的执行状态，状态全在 state.runs 里。
// 所以脚本不能有副作用、不能看时间和随机数：同样的 runs + 同样的规则，必须走到同样的下一步（runScript 是纯函数）。
//
// 记录怎么对上脚本（都是 state.runs 本身能看出来的，不另存）：
// - 一轮（lap）= 最近一次追加（followUp）开始的那些记录：追加重新入线就是「从那一段起重新没记录」，脚本拿 from 知道从哪一段进来。
//   轮数上限因此天然从追加开始重新算。
// - 重来（retryPipeline、看门狗重跑、发不出去后人点继续）会在同一段后面再记一次：脚本停在这一段、或者没想到这里还有一次同段的记录，
//   就当前一次作废，从头再放一遍。作废的那一次不算一轮。
// - 结果读不出来（没跑完 / 被人停掉 / 没有结果块）引擎自己停下等人，不交给脚本猜（修改守则 9）。
// - 脚本坏了（语法错、没有 default export、抛了停住信号以外的异常）、要跑的段和记录对不上：这条流水线停下，note 里写清楚是哪个文件、什么错。
//
// 交付前后的三道闸（verify / 推分支开 PR 之后等 CI / 合 integration 之后预发布）和推分支本身由 Kernel 自己跑（runner），不花模型 token；
// 脚本照样 run("verify") / run("ship") / run("ci") / run("stage") 拿结果定路线——记录、重放、重来的规矩和模型段一样。
// 脚本 ship() = 交付收尾进待上线；这一轮没跑过 verify 就 ship() 的（老路线、老记录）由 runner 一口气推分支 / 开 PR / 合 integration。
// Codex 外部评审也在 runner：脚本只写 run("review")。
import { realpathSync, statSync } from "fs";
import { isAbsolute, join, relative, resolve } from "path";
import { ROOT, cfg, expandHome } from "./util.ts";
import type { PipelineConf, StageRun } from "./pipeline.ts";

export type StageId = "triage" | "plan" | "planReview" | "implement" | "test" | "review" | "fix" | "verify" | "ship" | "ci" | "stage" | "release";
/** Kernel 自己跑的段（不花模型 token）：verify = 跑项目登记的 verify 命令；ship = 推分支 + 开 PR（不合）；
 *  ci = 等 PR 的检查；stage = 合 integration + 跑项目登记的预发布命令。脚本 run() 它们和模型段一样拿结果 */
export type GateStage = "verify" | "ship" | "ci" | "stage";
export const GATE_STAGES: readonly GateStage[] = ["verify", "ship", "ci", "stage"];
/** 由模型跑的阶段（Kernel 有这几段的指令 stagePrompt）；闸和 release 由 Kernel 自己做 */
export type AgentStage = Exclude<StageId, GateStage | "release">;
export const AGENT_STAGES: readonly AgentStage[] = ["triage", "plan", "planReview", "implement", "test", "review", "fix"];
/** 脚本能 run() 的段 */
export type RunnableStage = AgentStage | GateStage;
const RUNNABLE: readonly RunnableStage[] = [...AGENT_STAGES, ...GATE_STAGES];
const KNOWN: readonly StageId[] = [...RUNNABLE, "release"];
export const isGate = (s: string): s is GateStage => (GATE_STAGES as readonly string[]).includes(s);

/** 节点条上的一个节点：脚本文件导出的 phases 决定顺序和名字 */
export interface Phase { stage: StageId; label: string }

export type EngineStep =
  | { kind: "next"; stage: RunnableStage; opts: { note?: string } }
  | { kind: "stop"; status: "waiting" | "stopped"; note: string }
  | { kind: "done"; status: "answered"; note: string }
  | { kind: "ship" };

/** run() 的返回：这一段 ```ownward-stage 块的结构化结果。自测段的 verdict 一定是 { passed, failed } 或 null（Kernel 从退出码认的，null = 没认出）。
 *  Kernel 段的结果由 Kernel 写（形状见 coding.js 文件头）。能返回的一定是跑完了的（outcome done） */
export type StageResult = Record<string, any> & { outcome: "done" };
export interface ScriptApi {
  run(stage: RunnableStage, opts?: { note?: string }): Promise<StageResult>;
  /** 停下等人（waiting）。抛出信号直接结束这一次重放，写不写 return 都行 */
  stop(note: string): never;
  /** 办完了、不交付（answered）：查询类、不改代码的活 */
  answered(note: string): never;
  /** 交付收尾、进待上线。这一轮跑过 verify 的只记待上线；没跑过的（老路线）由 Kernel 一口气推分支 / PR / 合 integration */
  ship(): never;
  /** 规则（config.json pipeline.coding，pipelineConfig 归一化过；只读） */
  conf: Readonly<PipelineConf>;
  /** 这一轮从哪一段进来：正常是 triage；追加的话从 fix（或查询答完后从 triage）重新入线 */
  from: StageId;
  /** 记录里最近一段的时刻（ISO）。重放时不变；脚本不要自己取 Date */
  now: string;
}
export type PipelineScript = (api: ScriptApi) => unknown;

type Halt = { step: EngineStep; fatal?: boolean } | { supersede: number };
class Signal { constructor(readonly halt: Halt) {} }

const lapStart = (runs: readonly StageRun[]) => Math.max(0, runs.findLastIndex((r) => !!r.followUp));
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const errText = (e: any, path?: string): string => {
  // bun 的语法错是 AggregateError，每条 BuildMessage 带行列
  const subs = Array.isArray(e?.errors) ? e.errors.slice(0, 3).map((x: any) => `${x?.message ?? x}${x?.position?.line ? `（第 ${x.position.line} 行）` : ""}`) : [];
  let text = subs.length ? subs.join("；") : String(e?.message ?? e);
  // 运行时异常：从调用栈里找脚本文件那一帧，带上第几行（不然只知道「炸了」，不知道炸在哪）
  if (!subs.length && path && typeof e?.stack === "string") {
    const m = new RegExp(`${escapeRe(path)}:(\\d+)(?::(\\d+))?`).exec(e.stack);
    if (m) text += `（第 ${m[1]} 行${m[2] ? ` 第 ${m[2]} 列` : ""}）`;
  }
  return text.slice(0, 400);
};

/** 一次重放的时限。脚本只做判断、不该有 IO，正常几毫秒；`await new Promise(() => {})` 这种永不结束的写法
 *  以前会让 sweeping 永远是 true，所有流水线静默停住。同步死循环这道闸拦不住（脚本和 daemon 同一个线程）——
 *  见 SELF.md「路线脚本」：脚本只能放在 prompts/pipelines/ 下，改它等于改 daemon 的代码，要过 verify 和评审 */
export const SCRIPT_TIMEOUT_MS = 5_000;

/**
 * 把脚本对着记录重放一遍，得到下一步。纯函数：给定 runs 和 conf，结果确定；不落盘、不发送。
 * runs 的最后一段应该已经结束（runner 在一段收尾后才问下一步）。
 */
export async function runScript(script: PipelineScript, ctx: { runs: readonly StageRun[]; conf: PipelineConf; file?: string; path?: string; phases?: readonly Phase[]; timeoutMs?: number }): Promise<EngineStep> {
  const name = ctx.file ?? "路线脚本", label = (s: string) => stageLabel(s, ctx.phases);
  const fatal = (note: string): EngineStep => ({ kind: "stop", status: "stopped", note });
  const lap = ctx.runs.slice(lapStart(ctx.runs));
  const from: StageId = lap[0]?.stage ?? "triage";
  const now = lap.reduce((t, r) => (r.endedAt ?? r.startedAt ?? "") > t ? (r.endedAt ?? r.startedAt) : t, "");
  const conf = deepFreeze(structuredClone(ctx.conf));
  // 中途放弃的：没结束、后面又有记录（发不出去停下后人点了重来）
  const dropped = new Set<number>(lap.flatMap((r, i) => (!r.endedAt && i < lap.length - 1 ? [i] : [])));

  for (let pass = 0; pass <= lap.length; pass++) {
    const live = lap.map((r, i) => ({ r, i })).filter(({ i }) => !dropped.has(i));
    let cur = 0, halted: Halt | undefined;
    const halt = (h: Halt): never => { halted ??= h; throw new Signal(halted); };
    const api: ScriptApi = {
      conf, from, now,
      async run(stage, opts = {}) {
        if (halted) throw new Signal(halted);   // 脚本吞了信号接着跑：后面的 run 一律不认
        if (!RUNNABLE.includes(stage)) halt({ step: fatal(`${name} 要跑不认识的阶段「${String(stage)}」`), fatal: true });
        const at = live[cur];
        if (!at) halt({ step: { kind: "next", stage, opts: typeof opts?.note === "string" && opts.note ? { note: opts.note } : {} } });
        if (at.r.stage !== stage) {
          const prev = live[cur - 1];
          if (prev && prev.r.stage === at.r.stage) halt({ supersede: prev.i });   // 上一段重来过：前一次作废
          halt({ step: fatal(`${name} 和记录对不上：脚本要「${label(stage)}」，记录里这里是「${label(at.r.stage)}」（改过路线脚本或规则？）`), fatal: true });
        }
        cur++;
        const r = at.r, l = label(r.stage);
        if (!r.endedAt) halt({ step: fatal(`「${l}」还没跑完，记录后面却还有别的段`), fatal: true });
        if (r.outcome === "interrupted") halt({ step: { kind: "stop", status: "stopped", note: `「${l}」被人停掉了` } });
        if (r.outcome !== "done") halt({ step: { kind: "stop", status: "waiting", note: `「${l}」没跑完（${r.outcome ?? "未知"}）：${r.summary?.slice(0, 200) ?? ""}` } });
        if (!r.data) halt({ step: { kind: "stop", status: "waiting", note: `「${l}」没有给出结果块，不知道下一步，去任务里看看` } });
        const out = { ...structuredClone(r.data), outcome: "done" as const };
        // 自测的 verdict 只认 Kernel 从退出码认出来的形状；别的（老记录里模型自己写的）一律当没认出
        if (r.stage === "test") { const v = out.verdict; out.verdict = v && typeof v === "object" && typeof v.passed === "boolean" && Array.isArray(v.failed) ? v : null; }
        // 跳不跳过方案 / 评审由 runner 在判断 / 自测段收尾时按当时的规则记进结果（skipPlan / skipReview），脚本只读记下的值：
        // 事后在设置页改了 skip，在跑的线重放才对得上记录。老记录没记：看记录里紧跟着的是哪一段，那就是当时的决定
        const after = live[cur]?.r.stage;
        if (r.stage === "triage" && typeof out.skipPlan !== "boolean" && out.route === "code" && (after === "plan" || after === "implement")) out.skipPlan = after === "implement";
        if (r.stage === "test" && typeof out.skipReview !== "boolean" && (after === "review" || after === "verify" || after === "ship")) out.skipReview = after !== "review";
        return out;
      },
      stop: (note) => halt({ step: { kind: "stop", status: "waiting", note: String(note) } }),
      answered: (note) => halt({ step: { kind: "done", status: "answered", note: String(note) } }),
      ship: () => halt({ step: { kind: "ship" } }),
    };
    const ms = ctx.timeoutMs ?? SCRIPT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((res) => { timer = setTimeout(() => res("timeout"), ms); });
    try {
      const r = await Promise.race([Promise.resolve().then(() => script(api)), timeout]);
      if (r === "timeout" && !halted) {
        const step = fatal(`${name} 超过 ${Math.round(ms / 100) / 10} 秒没结束（有永远不会完成的 await？），已停下`);
        halted = { step, fatal: true };   // 还挂着的那次脚本之后再调 run() 也一律不认
        return step;
      }
    } catch (e) { if (!(e instanceof Signal) && !halted) return fatal(`${name} 出错：${errText(e, ctx.path)}`); }
    finally { clearTimeout(timer); }
    // 脚本吞了信号、自己正常返回了：以第一次停住为准
    const h = halted as Halt | undefined;
    if (!h) return fatal(`${name} 走完了却没说下一步（要以 ship() / answered() / stop() 结束）`);
    if ("supersede" in h) { dropped.add(h.supersede); continue; }
    if (h.fatal || h.step.kind === "next") return h.step;
    let rest = live.slice(cur);
    if (h.step.kind === "ship") rest = rest.filter(({ r }) => r.stage !== "ship" && r.stage !== "release");
    if (!rest.length) return h.step;
    // 脚本在这里停了，记录却接着有同一段：人点了重来（或看门狗重跑），前一次作废
    const prev = live[cur - 1];
    if (prev && rest[0].r.stage === prev.r.stage) { dropped.add(prev.i); continue; }
    return fatal(`${name} 和记录对不上：脚本在「${prev ? label(prev.r.stage) : from}」之后就结束了，记录里后面还有「${label(rest[0].r.stage)}」（改过路线脚本或规则？）`);
  }
  return fatal(`${name} 重放不收敛（记录里重来的次数比记录还多？）`);
}

// ---- 脚本加载 ----
/** 内置的路线脚本目录；conf.script 写相对名就在这里找 */
export const PIPELINES_DIR = join(ROOT, "prompts", "pipelines");
export const DEFAULT_SCRIPT = "coding.js";
export function scriptFile(name?: string): string {
  const n = expandHome(String(name ?? "").trim() || DEFAULT_SCRIPT);
  return isAbsolute(n) ? n : join(PIPELINES_DIR, n);
}
// 脚本在 daemon 进程里 require 执行：放在哪儿就等于谁能往 daemon 里塞代码。只认 prompts/pipelines/ 之下
// （进 git、改了要过 verify 和评审）；vault 这种谁都能写的地方不行。测试用 allowPipelineRoot 加临时目录
const extraRoots = new Set<string>();
/** 测试用：额外允许一个目录（返回撤销函数） */
export function allowPipelineRoot(dir: string): () => void { const r = realOr(dir); extraRoots.add(r); return () => { extraRoots.delete(r); }; }
const realOr = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
const inside = (root: string, file: string) => { const r = relative(root, file); return !!r && !r.startsWith("..") && !isAbsolute(r); };
/** 路线脚本的位置合不合规：真实路径（解开软链）必须在 prompts/pipelines/ 下 */
export function scriptAllowed(file: string): boolean {
  const real = realOr(file);
  return [realOr(PIPELINES_DIR), ...extraRoots].some((root) => inside(root, real));
}
/** note 里给人看的文件名：仓库里的写相对路径 */
const shown = (file: string) => { const r = relative(ROOT, file); return r && !r.startsWith("..") && !isAbsolute(r) ? r : file; };

export type Loaded = { ok: true; file: string; script: PipelineScript; phases: Phase[] } | { ok: false; file: string; error: string };
const cache = new Map<string, { mtime: number; checked: number; v: Loaded }>();
/**
 * 同步加载（bun 的 require 能直接载 ES module）：节点条（pipelineNodes）是同步投影，要随时拿得到 phases。
 * 按 mtime 缓存，改了脚本下一次就用新的，不用重启。maxAgeMs > 0 时这么久内不再 stat（给看板这种一次画很多条的）
 */
export function loadPipeline(name?: string, maxAgeMs = 0): Loaded {
  const file = scriptFile(name), t = Date.now();
  if (!scriptAllowed(file)) return { ok: false, file, error: `路线脚本只能放在 prompts/pipelines/ 下（${file} 不在里面），没有加载` };
  let real = file;
  try { real = realpathSync(file); } catch { /* 不存在：下面 stat 报 */ }
  const hit = cache.get(real);
  if (hit && maxAgeMs > 0 && t - hit.checked < maxAgeMs) return hit.v;
  let mtime: number;
  try { mtime = statSync(file).mtimeMs; } catch (e: any) { return { ok: false, file, error: `读不到这个文件（${e?.code ?? errText(e)}）` }; }
  if (hit && hit.mtime === mtime) { hit.checked = t; return hit.v; }
  let v: Loaded;
  try {
    // require.cache 的键是真实路径（/var → /private/var 这类软链要先解开，否则删不掉旧的）；自己的缓存也按真实路径
    delete require.cache[real];
    const m = require(real);
    const phases = validPhases(m?.phases);
    if (typeof m?.default !== "function") v = { ok: false, file, error: "没有 export default 的路线函数" };
    else if (typeof phases === "string") v = { ok: false, file, error: phases };
    else v = { ok: true, file, script: m.default, phases };
  } catch (e) { v = { ok: false, file, error: errText(e, real) }; }
  cache.set(real, { mtime, checked: t, v });
  return v;
}
function validPhases(x: unknown): Phase[] | string {
  if (!Array.isArray(x) || !x.length) return "没有导出 phases（节点条的阶段顺序）";
  const out: Phase[] = [];
  for (const p of x) {
    if (!p || typeof p !== "object" || !KNOWN.includes((p as any).stage) || typeof (p as any).label !== "string" || !(p as any).label.trim()) return `phases 里有一项不对：${JSON.stringify(p)?.slice(0, 120)}（stage 只能是 ${KNOWN.join(" / ")}，label 要有字）`;
    out.push({ stage: (p as any).stage, label: (p as any).label.trim() });
  }
  return out;
}

/** 当前生效的脚本名：config.json pipeline.coding.script，缺省 coding.js */
const activeScript = () => { const s = (cfg as any)?.pipeline?.coding?.script; return typeof s === "string" ? s : undefined; };
/** 节点条的阶段顺序和名字。脚本坏了先退到内置的 coding.js；内置的也坏了，就用阶段 id 当名字（总要画得出来） */
export function pipelinePhases(name: string | undefined = activeScript()): Phase[] {
  const l = loadPipeline(name, 2000);
  if (l.ok) return l.phases;
  const d = name && scriptFile(name) !== scriptFile(DEFAULT_SCRIPT) ? loadPipeline(DEFAULT_SCRIPT, 2000) : l;
  return d.ok ? d.phases : KNOWN.map((stage) => ({ stage, label: stage }));
}
export function stageLabel(stage: string, phases: readonly Phase[] = pipelinePhases()): string {
  return phases.find((p) => p.stage === stage)?.label ?? stage;
}

/** runner 用：加载 conf.script 并重放，得到下一步。脚本加载不了 → 停下（stopped），note 里写文件和错误 */
export async function planNext(runs: readonly StageRun[], conf: PipelineConf): Promise<EngineStep> {
  const l = loadPipeline(conf.script);
  if (!l.ok) return { kind: "stop", status: "stopped", note: `路线脚本 ${shown(l.file)} 用不了：${(l as { error: string }).error}` };
  let path = l.file; try { path = realpathSync(l.file); } catch { /* 刚加载过，不会不在 */ }
  return runScript(l.script, { runs, conf, file: `路线脚本 ${shown(l.file)}`, path, phases: l.phases });
}
