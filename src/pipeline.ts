// 编码流水线（P2，2026-11-03 用户定）：派给角色的改代码任务走一条固定的线，人只在「待上线」拍板。
//   判断 → 方案 →（方案评审 → 改一次方案）→ 实现 → 自测 → 评审 →（修改 → 自测 → 评审）× ≤N → verify → 推分支开 PR → 等 CI → 合 integration → 预发布 → 待上线
//   方案评审只在改动大或方案自己标了高风险时跑（needsPlanReview），在写代码之前拦方案层面的错，比写完再返工便宜。
// 这个文件只放纯逻辑：规则、每段的指令、每段结果怎么读、节点视图。
// 路线（下一步去哪）写在 prompts/pipelines/coding.js，由 pipeline-engine.ts 重放（V3 P3.1）；推进（发消息、换模型、git / gh）在 pipeline-runner.ts。
//
// 设计要点：
// - 一个任务一个 worktree 一条分支走完全程；每段开头 /new 清上下文、按阶段换模型，只带上一段的产物，不带对话记录。
//   长会话的 token 和「按阶段换模型」一起解决。
// - 每段结束看命令终态（command-report.ts），不看模型说「我做完了」；自测过没过看 verify-commands 认出来的真实退出码。
// - 结果靠每段最后一个 ```ownward-stage 代码块（JSON）。读不出来就停下等人，不猜。
// - 推分支、开 PR、合 integration 由 Kernel 自己做（不花 token），合进受保护分支和发版永远停下等人。
// - verify / CI / 预发布三道闸也由 Kernel 自己跑、看真实退出码和 GitHub 的检查结果（2026-11-09 用户定：写代码的任务必须做完这几项，
//   检查页只是把做完的情况摆出来）。verify / 预发布的命令按项目登记（projects），verify 没登记时认仓库根的 verify.sh。
import { AGENT_STAGES, isGate, pipelinePhases, stageLabel, type AgentStage, type Phase, type RunnableStage, type StageId } from "./pipeline-engine.ts";
export { AGENT_STAGES, GATE_STAGES, isGate, type AgentStage, type GateStage, type RunnableStage, type StageId } from "./pipeline-engine.ts";

/** provider 只对评审段有效：codex = 起一个一次性只读的 codex exec 审改动（不在任务会话里，见 pipeline-runner.ts）。
 *  其余段要在任务会话里改文件、跑测试，只能是 Claude。codex 时 model 空 = 跟随 ~/.codex/config.toml */
export interface StageConf { model?: string; effort?: string; provider?: "claude" | "codex" }
export interface PipelineConf {
  enabled: boolean;
  /** 自动走流水线的角色 id；派发时也可以显式指定 pipeline=coding */
  roles: string[];
  integrationBranch: string;
  mergeMethod: "merge" | "squash" | "rebase";
  maxTestRounds: number;
  maxReviewRounds: number;
  stages: Record<AgentStage, StageConf>;
  /** 按路线覆盖「实现」段的模型 / 深度：do（调研思考、不改代码）用最强的思考模型，simple（小改动）用轻一点的 */
  routes: { do: StageConf; simple: StageConf };
  /** code 路线：判断段给的复杂度 → 方案 / 实现 / 修改 / 评审的思考深度（段自己写了 effort 就以段为准） */
  complexityEffort: Record<"low" | "medium" | "high", string>;
  /** 跳过的段（团队流程不同）：只认 plan / planReview / review */
  skip: SkippableStage[];
  /** 方案里要改的文件数到这个数就先评审方案（方案标了 risk: high 时不看文件数）；0 = 每个方案都评审 */
  planReviewMinFiles: number;
  /** 交付时自动合进 integrationBranch。integrationBranch 为空或这里为 false：只推分支开 PR */
  autoMergeIntegration: boolean;
  /** 什么算「上线」：任务的提交依次进了这些分支（2026-11-03 用户定：PR 合进 main，main 再合进 release）。空 = 只能手动标 */
  releasedWhen: string[];
  /** 路线脚本：相对 prompts/pipelines/ 的文件名或绝对路径，缺省 coding.js（pipeline-engine.ts） */
  script?: string;
  /** 按项目（任务的 project = 派发目录名）登记的 verify / 预发布命令。命令里可写 {branch}（任务分支）、{integration}（integration 分支） */
  projects: Record<string, ProjectGates>;
}
export interface ProjectGates { verify?: string; stage?: string }
export type SkippableStage = "plan" | "planReview" | "review";
const SKIPPABLE: readonly SkippableStage[] = ["plan", "planReview", "review"];
export const PIPELINE_DEFAULTS: PipelineConf = {
  enabled: false, roles: [], integrationBranch: "integration", mergeMethod: "merge", maxTestRounds: 2, maxReviewRounds: 3,
  routes: { do: { model: "fable", effort: "high" }, simple: { model: "opus", effort: "low" } },
  complexityEffort: { low: "low", medium: "medium", high: "high" },
  skip: [], planReviewMinFiles: 4, autoMergeIntegration: true, releasedWhen: ["main", "release"], projects: {},
  // 方案评审换一个模型看（方案是 fable 写的）：同一个模型审自己的方案容易看不出问题
  stages: { triage: { model: "sonnet" }, plan: { model: "fable" }, planReview: { model: "opus" }, implement: { model: "opus" }, test: { model: "sonnet" }, review: { model: "opus" }, fix: { model: "opus" } },
};
function routeConf(x: any, d: StageConf): StageConf {
  const o = x && typeof x === "object" ? x : {};
  const model = typeof o.model === "string" && o.model.trim() ? o.model.trim() : d.model, effort = typeof o.effort === "string" && o.effort.trim() ? o.effort.trim() : d.effort;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}
export function pipelineConfig(raw: any): PipelineConf {
  const c = raw && typeof raw === "object" ? raw : {};
  const str = (v: unknown, d: string) => (typeof v === "string" && v.trim() ? v.trim() : d);
  const int = (v: unknown, d: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10 ? (v as number) : d);
  const stages = {} as Record<AgentStage, StageConf>;
  for (const s of AGENT_STAGES) {
    const x = c.stages?.[s] && typeof c.stages[s] === "object" ? c.stages[s] : {};
    const codex = s === "review" && x.provider === "codex";
    // codex 审：没写模型就跟随 codex 自己的默认，不能落到 Claude 的缺省（opus）
    const model = codex ? str(x.model, "") : str(x.model, PIPELINE_DEFAULTS.stages[s].model!);
    stages[s] = { ...(model ? { model } : {}), ...(typeof x.effort === "string" && x.effort.trim() ? { effort: x.effort.trim() } : {}), ...(codex ? { provider: "codex" as const } : {}) };
  }
  return {
    enabled: c.enabled === true,
    roles: Array.isArray(c.roles) ? c.roles.filter((r: unknown): r is string => typeof r === "string" && !!r) : [],
    // 空字符串是「没有 integration」，不是没填
    integrationBranch: typeof c.integrationBranch === "string" ? c.integrationBranch.trim() : PIPELINE_DEFAULTS.integrationBranch,
    skip: Array.isArray(c.skip) ? c.skip.filter((x: unknown): x is SkippableStage => SKIPPABLE.includes(x as SkippableStage)) : [],
    planReviewMinFiles: Number.isInteger(c.planReviewMinFiles) && c.planReviewMinFiles >= 0 && c.planReviewMinFiles <= 100 ? c.planReviewMinFiles : PIPELINE_DEFAULTS.planReviewMinFiles,
    autoMergeIntegration: c.autoMergeIntegration !== false,
    releasedWhen: Array.isArray(c.releasedWhen) ? c.releasedWhen.filter((x: unknown): x is string => typeof x === "string" && !!x.trim()).map((x: string) => x.trim()) : [...PIPELINE_DEFAULTS.releasedWhen],
    mergeMethod: ["merge", "squash", "rebase"].includes(c.mergeMethod) ? c.mergeMethod : "merge",
    ...(typeof c.script === "string" && c.script.trim() ? { script: c.script.trim() } : {}),
    maxTestRounds: int(c.maxTestRounds, PIPELINE_DEFAULTS.maxTestRounds),
    maxReviewRounds: int(c.maxReviewRounds, PIPELINE_DEFAULTS.maxReviewRounds),
    stages,
    routes: {
      do: routeConf(c.routes?.do, PIPELINE_DEFAULTS.routes.do), simple: routeConf(c.routes?.simple, PIPELINE_DEFAULTS.routes.simple),
    },
    complexityEffort: { low: str(c.complexityEffort?.low, "low"), medium: str(c.complexityEffort?.medium, "medium"), high: str(c.complexityEffort?.high, "high") },
    projects: projectsOf(c.projects),
  };
}
/** projects 归一化：项目名非空；verify / stage 只留非空字符串；两样都没有的项目丢掉 */
function projectsOf(x: unknown): Record<string, ProjectGates> {
  const out: Record<string, ProjectGates> = {};
  if (!x || typeof x !== "object" || Array.isArray(x)) return out;
  for (const [name, v] of Object.entries(x as Record<string, any>)) {
    if (!name.trim() || !v || typeof v !== "object") continue;
    const g: ProjectGates = {};
    if (typeof v.verify === "string" && v.verify.trim()) g.verify = v.verify.trim();
    if (typeof v.stage === "string" && v.stage.trim()) g.stage = v.stage.trim();
    if (g.verify || g.stage) out[name.trim()] = g;
  }
  return out;
}

/** shell 单引号引用：占位符换进去的分支名不能被 shell 再解释 */
const shq = (s: string) => `'${s}'`;
/** 能换进命令的分支名：$、反引号、引号、反斜杠、空白一律不收（引号挡得住大多数，但人在登记的命令里自己又包了一层引号时就挡不住了） */
const SAFE_REF = /^[^\s$`'"\\]+$/;
/**
 * 这个项目这一道闸跑什么命令：登记的优先；verify 没登记时仓库在任务起点就有 verify.sh 就 `bash verify.sh`，别的不猜；预发布只认登记的。
 * 返回 null = 没有命令（这一段记 skipped）；error = 有命令但不能跑（分支名不安全），闸记失败、停下等人。{branch} / {integration} 换成引用过的值
 */
export function gateCommand(conf: Pick<PipelineConf, "projects" | "integrationBranch">, kind: "verify" | "stage", t: { project?: string; branch?: string }, hasVerifySh: boolean): { command: string } | { error: string } | null {
  const raw = conf.projects[t.project ?? ""]?.[kind] ?? (kind === "verify" && hasVerifySh ? "bash verify.sh" : null);
  if (!raw) return null;
  for (const [key, value] of [["branch", t.branch ?? ""], ["integration", conf.integrationBranch]] as const) {
    if (raw.includes(`{${key}}`) && !SAFE_REF.test(value)) return { error: `命令里的 {${key}} 换不进去：分支名「${value}」是空的或带了 $、反引号、引号、空白，不安全` };
  }
  return { command: raw.replace(/\{branch\}/g, () => shq(t.branch ?? "")).replace(/\{integration\}/g, () => shq(conf.integrationBranch)) };
}

export type StageOutcome = "done" | "failed" | "interrupted" | "unknown" | "cancelled";
export interface StageRun {
  stage: StageId; n: number;              // n = 第几次进入这一段（自测 / 评审会来回）
  mutationId?: string; model?: string;
  startedAt: string; endedAt?: string;
  outcome?: StageOutcome;
  summary?: string;                        // 这一段给人看的结论（截断）
  data?: any;                              // 这一段的结构化结果（ownward-stage 块）
  note?: string;                           // Kernel 的说明：为什么回退 / 停下
  sent?: boolean;                          // 这一段的指令已经发出（或结果未知：按 mutationId 等，不重发）
  followUp?: string;                       // 重新入线：人（或主会话转达）在这个改动上追加的话
  watchdogRetry?: boolean;                 // 看门狗打断的（卡住了）：重跑这一段，不算「被人停掉」
  attempts?: number;                       // 发送失败次数，到上限停下等人
  provider?: "claude" | "codex";           // 评审段由谁审（发出时按配置定下）；codex 出错这一轮换回 claude
  pgid?: number;                           // verify / 预发布命令的进程组：daemon 重启后先杀掉它再重跑
}
export type PipelineStatus = "running" | "waiting" | "done" | "answered" | "stopped";
export interface PipelineState {
  kind: "coding";
  status: PipelineStatus;
  route?: "answer" | "do" | "simple" | "code";
  /** 判断段给的复杂度（code 路线用它定思考深度） */
  complexity?: "low" | "medium" | "high";
  runs: StageRun[];
  note?: string;                           // waiting / stopped 的原因；done 时的一句话结论
  prUrl?: string;
  base?: string;                           // PR / 合并的目标分支
  integrated?: boolean;
  headSha?: string;                        // 交付时任务分支的提交：判上线看它进没进 releasedWhen 的分支
  reached?: string[];                      // 已经进了的 releasedWhen 分支（按顺序）
  released?: boolean;                      // 上线了：任务锁住，新需求开新任务
  releasedAt?: string;
  releasedBy?: "git" | "user";
  addenda?: { at: string; text: string }[];   // 流水线跑着的时候人补充的话：后面每段都带上
  /** 答完之后人在任务页接着问、进了对话模式的时刻（第一句时带过说明）；重新入线时清掉 */
  chatSince?: string;
}

export function currentRun(p: PipelineState): StageRun | undefined { return p.runs[p.runs.length - 1]; }
export function roundsOf(p: PipelineState, stage: StageId): number { return sinceFollowUp(p).filter((r) => r.stage === stage).length; }
/** 轮数上限从最近一次追加算起：上一轮用掉的次数不该卡住这次的修改 */
export function sinceFollowUp(p: PipelineState): StageRun[] { const i = p.runs.findLastIndex((r) => !!r.followUp); return i < 0 ? p.runs : p.runs.slice(i); }

/** 每段最后一个 ```ownward-stage 块。没有、坏了都返回 null：上层停下等人，不猜 */
export function parseStageResult(text: string): any | null {
  const blocks = [...String(text || "").matchAll(/```ownward-stage\s*\n([\s\S]*?)```/g)];
  if (!blocks.length) return null;
  try { const v = JSON.parse(blocks[blocks.length - 1][1].trim()); return v && typeof v === "object" ? v : null; } catch { return null; }
}
/** 给人看的结论：去掉结果块和「值得记住的」 */
export function stageSummary(text: string, max = 1500): string {
  const body = String(text || "").replace(/```ownward-stage[\s\S]*?```/g, "").replace(/\n[#*\s]*值得记住的[\s\S]*$/, "").trim();
  return body.length > max ? `${body.slice(0, max)}…` : body;
}

export interface VerifyRecord { label: string; scope?: string; ok: boolean | null; trust: string }
/** 自测过没过：只认 verify-commands 认出来的真实结果（同一段命令以最后一次为准）。null = 没认出跑过测试 */
export function testVerdict(verifies: readonly VerifyRecord[]): { passed: boolean; failed: string[] } | null {
  const last = new Map<string, VerifyRecord>();
  for (const v of verifies) last.set(`${v.label}|${v.scope ?? ""}`, v);
  const known = [...last.values()].filter((v) => v.ok !== null);
  if (!known.length) return null;
  const failed = known.filter((v) => v.ok === false).map((v) => v.scope || v.label);
  return { passed: !failed.length, failed };
}

/** 一条验收标准：id 给人和评审对号，check 是一句能判对错的断言 */
export interface Acceptance { id: string; check: string }
export type AcceptanceStatus = "pass" | "fail" | "uncovered";
/** 评审对一条验收标准的判定；evidence 是依据（文件:行、测试名）或缺什么 */
export interface AcceptanceResult { id: string; status: AcceptanceStatus; evidence: string }
/** 评审发现的「已定事项被改回去」 */
export interface Drift { what: string; where: string }
const clipStr = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
/** 方案段的已定事项：只留非空字符串，最多 12 条 */
export function settledOf(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => clipStr(x, 400)).filter(Boolean).slice(0, 12) : [];
}
/** 方案段的验收标准：模型没写 id 就按顺序补 AC-n，没有 check 的丢掉，最多 12 条 */
export function acceptanceOf(v: unknown): Acceptance[] {
  if (!Array.isArray(v)) return [];
  const out: Acceptance[] = [];
  for (const x of v) {
    const check = typeof x === "string" ? clipStr(x, 400) : clipStr(x?.check, 400);
    if (!check) continue;
    out.push({ id: clipStr(x?.id, 20) || `AC-${out.length + 1}`, check });
    if (out.length >= 12) break;
  }
  return out;
}
/** 评审段的逐条判定：认不出的状态当 uncovered（看不出 ≠ 通过） */
export function acceptanceResultsOf(v: unknown): AcceptanceResult[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x && typeof x === "object" && clipStr(x.id, 20)).slice(0, 20).map((x) => ({
    id: clipStr(x.id, 20), status: (["pass", "fail", "uncovered"].includes(x.status) ? x.status : "uncovered") as AcceptanceStatus, evidence: clipStr(x.evidence, 600),
  }));
}
export function driftOf(v: unknown): Drift[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === "string" ? { what: clipStr(x, 600), where: "" } : { what: clipStr(x?.what, 600), where: clipStr(x?.where, 200) })).filter((x) => x.what).slice(0, 20);
}
/** 评审结论自相矛盾的地方：写了 pass，却列了没过的验收或被改回去的已定事项。路线按「要改」走 */
export function reviewBlockers(d: any): string[] {
  const out = driftOf(d?.drift).map((x) => `已定事项被改回去：${x.what}${x.where ? `（${x.where}）` : ""}`);
  for (const a of acceptanceResultsOf(d?.acceptance)) if (a.status === "fail") out.push(`验收 ${a.id} 没过${a.evidence ? `：${a.evidence}` : ""}`);
  return out;
}

/** 这份方案要不要先评审：规则里没跳过，且方案自己标了 risk: high、或要改的文件数到了 planReviewMinFiles（0 = 都审）。
 *  只在方案段收尾时由 runner 调一次，结果记进那一段的 data.reviewPlan；路线（coding.js / nextStep）只读记下的值，不按当前规则重算 */
export function needsPlanReview(plan: any, conf: Pick<PipelineConf, "skip" | "planReviewMinFiles">): boolean {
  if (conf.skip.includes("planReview")) return false;
  if (plan?.risk === "high" || conf.planReviewMinFiles === 0) return true;
  const files = Array.isArray(plan?.files) ? plan.files.filter((x: unknown) => typeof x === "string" && x.trim()).length : 0;
  return files >= conf.planReviewMinFiles;
}
/** 方案评审要改时，「方案」段重写的 note（以「方案评审」开头：指令里带上一版方案和评审意见）。coding.js 用同一句 */
export const PLAN_REVISE_NOTE = "方案评审：要改";

const RESULT_RULE = "最后用一个 ```ownward-stage 代码块输出结果（合法 JSON，只有这一个块）。Ownward 只读这个块决定下一步，读不出来就会停下等人。";
const NO_PUSH = "不要 push、不要开 PR、不要合并任何分支：这些由 Ownward 在后面统一做。";

export interface PromptCtx {
  task: string;                       // 用户的原话
  branch?: string; base?: string;     // 任务分支、起点提交（git diff <base>...HEAD）
  plan?: string; planVerify?: string[];
  /** 方案段从需求里摘出的已定事项（原样），后面每段都带上，评审查有没有被改回去 */
  settled?: string[];
  /** 方案段写的验收标准，评审逐条判 pass / fail / uncovered */
  acceptance?: Acceptance[];
  /** 方案评审的意见：给重写方案的那一次 */
  planIssues?: string;
  issues?: string;                    // 评审意见或自测失败，给「修改」段
  testReport?: string;
  noTests?: boolean;
  /** 自测重跑的原因（上次没认出测试结果） */
  retryHint?: string;
  /** 判断段给的路线：do = 不改代码的活，「实现」段直接办完就结束 */
  route?: PipelineState["route"];
}
/** 每段的指令。只放这一段要的东西：上一段的产物，不放对话记录 */
export function stagePrompt(stage: AgentStage, c: PromptCtx): string {
  const head = `【编码流水线 · ${stageLabel(stage)}】\n用户的需求：\n${c.task.trim()}\n`;
  const diff = c.base ? `任务分支 ${c.branch ?? "当前分支"}，起点提交 ${c.base}（看改动：git diff ${c.base}...HEAD）。` : "";
  const settled = c.settled?.length ? `已定事项（需求里说定的，不得改动）：\n${c.settled.map((x) => `- ${x}`).join("\n")}\n` : "";
  const ac = c.acceptance?.length ? `验收标准（评审会逐条对照）：\n${c.acceptance.map((x) => `- ${x.id}：${x.check}`).join("\n")}\n` : "";
  switch (stage) {
    case "triage": return `${head}
这一段只判断，不改文件。先看相关代码，再定这件事怎么走：
- answer：简单的查询和回答（查个数、看段代码、解释一下），不需要改代码。直接在这一轮把问题回答完整，你的回答就是最终结果。
- do：不改仓库代码，但要真正动手或深入分析：查库出报告、整理清单、写或建文档、跑脚本、排查问题。这一段不做，交给下一段（更强的模型）去做。
- simple：改动很小、很明确（一两个文件、没有设计取舍），不需要单独写方案。
- code：要正式改代码，需要先写方案。
complexity 是这件事本身的复杂度：low（改动或问题很直接）、medium（要理解几处代码）、high（跨模块、有设计取舍或风险）。它决定后面各段想多深。
${RESULT_RULE}
{"route": "answer|do|simple|code", "complexity": "low|medium|high", "reason": "一句话"}`;
    case "plan": return `${head}
${c.planIssues ? `上一版方案：\n${c.plan ?? "（没读到）"}\n${settled}${ac}方案评审的意见：\n${c.planIssues}\n
在上一版的基础上只改评审指出的地方，其余原样保留（settled、acceptance 也原样带上，除非意见说它们错了）；不同意某条就在方案里写明理由。\n` : ""}这一段只写方案，不改文件。读够代码，写清楚：改哪些文件、怎么改、有什么取舍，以及怎么验证（具体到要跑的测试命令）。
另外给两样东西，后面每一段都会带上，评审逐条对照：
- settled：需求原话（含后来追加的要求）里已经说定的口径、取值、范围、不做什么，逐条原样摘出来，不加你自己的理解；需求里没说定什么就给空数组。
- acceptance：验收标准，3–8 条，每条一句能判对错的断言（例：「传 status=draft 返回 400」「完成率 = (检查点数 − 失败数) / 检查点数」），不写「体验流畅」这种判断不了的话；需求里给了具体数字就用那个数字。
再给 files（要改的文件）和 risk：改数据模型 / 表结构、接口契约、状态机、权限，或者你对做法没把握，写 high；否则 low。Ownward 按它决定写代码前要不要先评审方案。
${RESULT_RULE}
{"plan": "方案正文（markdown）", "verify": ["要跑的测试命令"], "settled": ["已定事项原文"], "acceptance": [{"id": "AC-1", "check": "一句能判对错的断言"}], "files": ["要改的文件"], "risk": "low|high"}`;
    case "planReview": return `${head}
你是方案评审，这一段只读，不改任何文件。代码还没写：读需求、方案和方案要动的代码，只找会让实现返工的方案层面问题——
和已有逻辑冲突（例：在这里过滤掉命中的记录，会被已有的自动关闭逻辑当成「已修复」）、漏掉的情况或调用方、和已定事项相反、
验收标准判断不了或漏了需求里的要求。不提措辞、格式和写代码时自然会处理的细节。
${c.plan ? `方案：\n${c.plan}\n` : ""}${settled}${ac}
${RESULT_RULE}
{"verdict": "pass|revise", "issues": [{"where": "方案的哪部分 / 哪个文件", "problem": "问题", "fix": "建议怎么改"}]}`;
    case "implement": if (c.route === "do") return `${head}
这件事判断为不需要改仓库代码的活：直接把它办完（查数据、整理、写文档、跑脚本都在这一段做）。不要改仓库里的代码；对外发消息、写生产库这类动作照常会问用户。
最后一条回复写给用户看：先说结论，再说依据和做了什么。这就是交给用户的最终结果。
${RESULT_RULE}
{"summary": "一句话结论"}`;
      return `${head}${diff}
${c.plan ? `方案：\n${c.plan}\n` : "这件事判断为简单改动，没有单独的方案，按需求直接改。\n"}${settled}${ac}
按方案改代码，改完自己跑一遍相关测试，然后 git add 并 git commit 到当前分支（中文 conventional commit）。${NO_PUSH}
${RESULT_RULE}
{"summary": "改了什么", "files": ["改动的文件"]}`;
    case "test": return `${head}${diff}
这一段只验证，不改代码。${c.planVerify?.length ? `方案里要求跑：\n${c.planVerify.map((x) => `- ${x}`).join("\n")}\n` : ""}再加上和改动相关的项目测试。
跑法有硬要求，Ownward 靠退出码判断过没过：每条测试命令单独一次 Bash 调用，命令里只有测试本身（前面可以带 cd 目录 &&），不要接 ;、|、||、echo $?，也不要和别的命令拼在一起。
${c.retryHint ? `上一次的问题：${c.retryHint}。这次严格按上面的跑法重跑。\n` : ""}项目确实没有测试时如实说，不要编。
${RESULT_RULE}
{"passed": true, "noTests": false, "failures": ["失败的用例和原因"]}`;
    case "review": return `${head}${diff}
你是评审，这一段只读，不改任何文件。用 git diff ${c.base ?? "<起点>"}...HEAD 看全部改动，对照需求和方案找问题：正确性、遗漏的情况、安全、和项目已有写法不一致的地方。只提真问题，不提风格偏好。
${c.plan ? `方案：\n${c.plan}\n` : ""}${settled}${ac}${c.testReport ? `自测结果：\n${c.testReport}\n` : ""}
除了找问题，还要做两件对照：
1. 已定事项有没有被改回去：对照需求原话、后来追加的要求${settled ? "和上面列的已定事项" : ""}，看改动里有没有和它们相反、或擅自换了取值范围的地方（例：说好 7 天改成了 30 天、说好不动的文件被改了）。每处写进 drift，同时作为一条问题写进 issues。
2. ${ac ? "验收标准逐条判：pass = 改动里能看到它成立（写依据：文件:行、测试名）；fail = 能看到它不成立，同时写进 issues；uncovered = 看不出成立还是不成立（没实现、没测试覆盖），写清缺什么。" : "这次没有验收标准，acceptance 给空数组。"}
有 drift 或 fail 时 verdict 必须是 changes。uncovered 不挡交付，但一定要列出来，人在待上线时会看。
回复正文先用一张小表列验收逐条结果和被改回去的地方，再写其他问题。
${RESULT_RULE}
{"verdict": "pass|changes", "issues": [{"file": "路径", "problem": "问题", "fix": "建议怎么改"}], "acceptance": [{"id": "AC-1", "status": "pass|fail|uncovered", "evidence": "依据，或缺什么"}], "drift": [{"what": "哪条已定事项被改成了什么", "where": "文件:行"}]}`;
    case "fix": return `${head}${diff}
要处理的问题：\n${c.issues ?? "（无）"}\n
${settled}${ac}逐条改掉，改完自己跑一遍相关测试，git add 并 git commit 到当前分支。不同意某条意见就在结果里说明理由，不要硬改。${NO_PUSH}
${RESULT_RULE}
{"summary": "改了什么", "declined": [{"issue": "没改的那条", "why": "理由"}]}`;
  }
}

/** 评审写了 pass 但列了没过的验收 / 被改回去的已定事项时，修改段的 note（以「评审」开头：指令里带评审意见）。coding.js 用同一句 */
export const CONTRADICT_NOTE = "评审：结论写了通过，但列了没过的验收或被改回去的已定事项，按要改处理";

export type Next =
  | { kind: "stage"; stage: RunnableStage; note?: string }
  | { kind: "ship" }
  | { kind: "stop"; status: Exclude<PipelineStatus, "running">; note: string };

/**
 * 参照规格（V3 P3.1 起 runner 不再调它）：路线改由 prompts/pipelines/coding.js 写、pipeline-engine.ts 重放。
 * 留着给 pipeline.test.ts 和 pipeline-engine.test.ts 当对照——默认脚本必须和它逐条走出同样的下一步；确认不再需要对照后可以删。
 * 一段跑完之后去哪。run 是刚结束的那段（outcome / data 已填好）；verdict 只对自测段有意义。
 * 规则：出错 / 读不出结果 → 停下等人；被人停掉 → 停；自测没过回「修改」，超轮数停；评审要改回「修改」，超轮数停。
 * 评审过了 → verify → 推分支开 PR → CI → 合 integration + 预发布 → 待上线；verify / CI 没过回「修改」（和自测共用 maxTestRounds），预发布没过停下。
 */
export function nextStep(p: PipelineState, run: StageRun, conf: PipelineConf, verdict?: ReturnType<typeof testVerdict>): Next {
  const label = stageLabel(run.stage);
  if (run.outcome === "interrupted") return { kind: "stop", status: "stopped", note: `「${label}」被人停掉了` };
  if (run.outcome !== "done") return { kind: "stop", status: "waiting", note: `「${label}」没跑完（${run.outcome ?? "未知"}）：${run.summary?.slice(0, 200) ?? ""}` };
  const d = run.data;
  if (!d) return { kind: "stop", status: "waiting", note: `「${label}」没有给出结果块，不知道下一步，去任务里看看` };
  switch (run.stage) {
    case "triage":
      if (d.route === "answer") return { kind: "stop", status: "answered", note: "查询类，直接回答了" };
      if (d.route === "simple" || d.route === "do") return { kind: "stage", stage: "implement" };
      if (d.route === "code") return (typeof d.skipPlan === "boolean" ? d.skipPlan : conf.skip.includes("plan")) ? { kind: "stage", stage: "implement" } : { kind: "stage", stage: "plan" };
      return { kind: "stop", status: "waiting", note: `「判断」给了认不出的路线：${String(d.route)}` };
    case "plan":
      if (typeof d.plan !== "string" || !d.plan.trim()) return { kind: "stop", status: "waiting", note: "「方案」是空的" };
      // 要不要审由 runner 在这一段收尾时记进 d.reviewPlan（按评审意见改过的那一版记 false：直接实现，写完代码还有评审）
      return d.reviewPlan === true ? { kind: "stage", stage: "planReview" } : { kind: "stage", stage: "implement" };
    case "planReview":
      if (d.verdict === "pass") return { kind: "stage", stage: "implement" };
      if (d.verdict === "revise") return { kind: "stage", stage: "plan", note: PLAN_REVISE_NOTE };
      return { kind: "stop", status: "waiting", note: `「方案评审」给了认不出的结论：${String(d.verdict)}` };
    case "implement": if (p.route === "do") return { kind: "stop", status: "answered", note: "不涉及代码改动，办完了" };
      return { kind: "stage", stage: "test" };
    case "fix": return { kind: "stage", stage: "test" };
    case "test": {
      const passed = verdict ? verdict.passed : d.noTests === true;
      if (passed) return (typeof d.skipReview === "boolean" ? d.skipReview : conf.skip.includes("review")) ? { kind: "stage", stage: "verify" } : { kind: "stage", stage: "review", ...(verdict ? {} : { note: "项目没有可跑的测试，没有自测结果" }) };
      // 没认出结果是测量的问题，不是代码的问题：重跑一次自测并点明跑法，再认不出才停（2026-11-03 实测：模型把 bun test 和 echo $? 用 ; 串在一起）
      if (!verdict) {
        const reruns = sinceFollowUp(p).filter((r) => r.stage === "test" && r.note?.startsWith("没认出")).length;
        if (reruns >= 1) return { kind: "stop", status: "waiting", note: "两次都没认出测试结果（命令没有单独跑，看不出退出码），停下等你" };
        return { kind: "stage", stage: "test", note: "没认出测试结果：测试命令和别的命令拼在了一起，看不出退出码" };
      }
      const why = `测试没过：${verdict.failed.join("、")}`;
      const fixes = testFixes(p);
      if (fixes >= conf.maxTestRounds) return { kind: "stop", status: "waiting", note: `自测 ${fixes + 1} 次都没过（${why}），停下等你` };
      return { kind: "stage", stage: "fix", note: `自测：${why}` };
    }
    case "review": {
      // 写了 pass 却列了没过的验收 / 被改回去的已定事项：按要改走（评审自己说的不成立，不放行）
      if (!reviewWantsChanges(d) && d.verdict === "pass") return { kind: "stage", stage: "verify" };
      if (!reviewWantsChanges(d)) return { kind: "stop", status: "waiting", note: `「评审」给了认不出的结论：${String(d.verdict)}` };
      // 轮数只数「要改」的评审：verify / CI 没过回修之后的那次评审通过了，不该占评审的轮数
      const reviews = sinceFollowUp(p).filter((r) => r.stage === "review" && r.outcome === "done" && reviewWantsChanges(r.data)).length;
      if (reviews >= conf.maxReviewRounds) return { kind: "stop", status: "waiting", note: `评审 ${reviews} 轮还有意见，停下等你` };
      return { kind: "stage", stage: "fix", note: d.verdict === "pass" ? CONTRADICT_NOTE : "评审：要改" };
    }
    case "verify": {
      if (d.skipped || d.passed === true) return { kind: "stage", stage: "ship" };
      const fixes = testFixes(p), why = verifyNote(d);
      if (fixes >= conf.maxTestRounds) return { kind: "stop", status: "waiting", note: `${why}；自测 / verify / CI 已经回修 ${fixes} 次，停下等你` };
      return { kind: "stage", stage: "fix", note: why };
    }
    case "ship": return d.nothing ? { kind: "ship" } : { kind: "stage", stage: "ci" };
    case "ci": {
      if (d.state !== "fail") return { kind: "stage", stage: "stage" };
      const fixes = testFixes(p), why = ciNote(d);
      if (fixes >= conf.maxTestRounds) return { kind: "stop", status: "waiting", note: `${why}；自测 / verify / CI 已经回修 ${fixes} 次，停下等你` };
      return { kind: "stage", stage: "fix", note: why };
    }
    case "stage": return d.skipped || d.passed === true ? { kind: "ship" } : { kind: "stop", status: "waiting", note: stageFailNote(d) };
    default: return { kind: "stop", status: "waiting", note: `不认识的阶段 ${run.stage}` };
  }
}

/** 这一轮因为自测 / verify / CI 没过回修改的次数（共用 maxTestRounds） */
const testFixes = (p: PipelineState) => sinceFollowUp(p).filter((r) => r.stage === "fix" && /^(自测|verify|CI)/.test(r.note ?? "")).length;
/** 评审要改：verdict changes，或写了 pass 却列了没过的验收 / 被改回去的已定事项 */
export const reviewWantsChanges = (d: any) => d?.verdict === "changes" || (d?.verdict === "pass" && reviewBlockers(d).length > 0);
/** verify 没过时修改段的 note（以「verify」开头：指令里带上命令和输出尾巴）。coding.js 用同一句 */
export const verifyNote = (d: any) => `verify：\`${String(d?.command ?? "")}\` ${d?.exitCode === null || d?.exitCode === undefined ? "没跑起来" : `退出码 ${d.exitCode}`}`;
/** CI 没过时修改段的 note（以「CI」开头：指令里带上没过的检查和 PR）。coding.js 用同一句 */
export const ciNote = (d: any) => `CI：没过的检查 ${Array.isArray(d?.failed) && d.failed.length ? d.failed.join("、") : "（没拿到名字）"}`;
/** 预发布没过停下时的说明：带输出最后几行 */
export const stageFailNote = (d: any) => {
  const tail = String(d?.tail ?? "").trim().split("\n").slice(-5).join("\n");
  return `预发布没过（\`${String(d?.command ?? "")}\` ${d?.exitCode === null || d?.exitCode === undefined ? "没跑起来" : `退出码 ${d.exitCode}`}），已经合进 integration，停下等你${tail ? `：\n${tail}` : ""}`;
};

/** 给下一段拼上下文：从历史里取方案、最近的评审意见 / 自测失败 / verify 输出 / CI 没过的检查 */
export function promptContext(p: PipelineState, task: { task: string; branch?: string; startHead?: string }, nextNote?: string): PromptCtx {
  const lastOf = (s: StageId) => [...p.runs].reverse().find((r) => r.stage === s && r.outcome === "done");
  const plan = lastOf("plan")?.data, review = lastOf("review"), test = lastOf("test");
  let issues: string | undefined;
  if (nextNote?.startsWith("评审") && review?.data) {
    // 评审意见 + 它列的被改回去的已定事项、没过的验收（评审按要求也会写进 issues，重复一条无妨，漏了不行）
    const list = [...(Array.isArray(review.data.issues) ? (review.data.issues as any[]) : []).map((x) => `${x?.file ? `${x.file}：` : ""}${x?.problem ?? ""}${x?.fix ? `（建议：${x.fix}）` : ""}`), ...reviewBlockers(review.data)];
    if (list.length) issues = list.map((x, i) => `${i + 1}. ${x}`).join("\n");
  }
  else if (nextNote?.startsWith("自测")) issues = `${nextNote}\n${test?.summary ?? ""}`;
  else if (nextNote?.startsWith("verify")) {
    const v = lastOf("verify")?.data;
    issues = `交付前跑项目的 verify 没过：${nextNote.replace(/^verify：/, "")}\n输出的最后几十行：\n${String(v?.tail ?? "（没拿到输出）")}\n\n先自己单独跑一遍同一条命令确认，再改。`;
  } else if (nextNote?.startsWith("CI")) {
    const c = lastOf("ci")?.data;
    issues = `PR 上的 CI 没过：${nextNote.replace(/^CI：/, "")}${c?.url ? `\nPR：${c.url}（用 gh pr checks ${c.url} 看失败的检查，gh run view <run-id> --log-failed 看日志）` : ""}`;
  }
  const retryHint = nextNote?.startsWith("没认出") ? nextNote : undefined;
  const pr = lastOf("planReview")?.data;
  const planIssues = nextNote?.startsWith("方案评审") && Array.isArray(pr?.issues)
    ? (pr.issues as any[]).map((x, i) => `${i + 1}. ${x?.where ? `${x.where}：` : ""}${x?.problem ?? ""}${x?.fix ? `（建议：${x.fix}）` : ""}`).join("\n") : undefined;
  // 重新入线：每次追加都并进「需求」本身，此后每一段（含评审）都按它判——只放进修改段的话，评审会按原需求把追加的功能当成偏离删掉
  // （2026-11-03 实测：追加「multiply 支持第三个参数」，评审判偏离，修改段照着删了）。刚追加的那一轮，修改段另外把它当要处理的问题
  const follows = p.runs.filter((r) => r.followUp).map((r) => r.followUp!);
  const cur = currentRun(p);
  if (cur?.followUp && cur.stage === "fix" && !issues) issues = `用户在这个改动上追加的要求：\n${cur.followUp}`;
  const extra = [...follows, ...(p.addenda ?? []).map((a) => a.text)].map((t) => `- ${t}`).join("\n");
  return {
    task: [task.task, extra ? `\n\n后来追加的要求（和上面冲突时以这里为准）：\n${extra}` : ""].join(""), branch: task.branch, base: task.startHead,
    ...(typeof plan?.plan === "string" ? { plan: plan.plan, planVerify: Array.isArray(plan.verify) ? plan.verify.filter((x: unknown) => typeof x === "string") : [] } : {}),
    ...(settledOf(plan?.settled).length ? { settled: settledOf(plan?.settled) } : {}),
    ...(acceptanceOf(plan?.acceptance).length ? { acceptance: acceptanceOf(plan?.acceptance) } : {}),
    ...(issues ? { issues } : {}),
    ...(test ? { testReport: test.summary } : {}),
    ...(retryHint ? { retryHint } : {}),
    ...(planIssues ? { planIssues } : {}),
    ...(p.route ? { route: p.route } : {}),
  };
}

/** 节点视图用：每个阶段一个节点，状态取最近一次进入 */
export type NodeState = "pending" | "running" | "done" | "failed" | "waiting" | "skipped";
/** 节点的顺序和名字来自路线脚本导出的 phases（opts.phases 可以显式给）；JSON 形状不变 */
export function pipelineNodes(p: PipelineState, opts: { pendingApproval?: boolean; phases?: readonly Phase[] } = {}): { stage: StageId; label: string; state: NodeState; n: number; model?: string; summary?: string; note?: string }[] {
  const cur = currentRun(p);
  return (opts.phases ?? pipelinePhases()).map(({ stage, label }) => {
    const runs = p.runs.filter((r) => r.stage === stage), last = runs[runs.length - 1];
    let state: NodeState = "pending";
    if (last) {
      // 当前这段、流水线停着等人：不管它自己跑没跑完，都是「等你」（结果块读不出来时它是跑完了的）
      if (last === cur && p.status === "waiting") state = "waiting";
      else if (!last.endedAt) state = p.status === "running" ? (opts.pendingApproval && last === cur ? "waiting" : "running") : "failed";
      // Kernel 段没东西可做（项目没登记命令、PR 没有检查 / 没有 PR、没合进 integration）：跳过，不冒充做过
      else state = last.outcome !== "done" ? "failed" : isGate(stage) && (last.data?.skipped === true || (stage === "ci" && last.data?.state === "none")) ? "skipped" : "done";
    } else if (p.status === "answered" || ((stage === "plan" || stage === "planReview") && p.route === "simple") || (p.route === "do" && stage !== "implement")) state = stage === "triage" ? "done" : "skipped";
    // 方案没到要评审的程度：实现开始了，方案评审就是跳过
    else if (stage === "planReview" && p.runs.some((r) => r.stage === "implement")) state = "skipped";
    // 评审被规则跳过：自测过了直接到了 verify
    else if (stage === "review" && p.runs.some((r) => r.stage === "verify")) state = "skipped";
    if (stage === "release" && p.status === "done") state = p.released ? "done" : p.integrated === false && !p.prUrl && !p.headSha ? "skipped" : "waiting";
    // 线走完了还没轮到的段（没用上的「修改」）是跳过，不是「未开始」
    else if (state === "pending" && (p.status === "done" || p.status === "answered")) state = "skipped";
    return { stage, label, state, n: runs.length, ...(last?.model ? { model: last.model } : {}), ...(last?.summary ? { summary: last.summary } : {}), ...(last?.note ? { note: last.note } : {}) };
  });
}

/** 上线了没有：releasedWhen 的分支按顺序都进了才算 */
export function releaseProgress(p: PipelineState, conf: PipelineConf): { reached: string[]; missing: string[]; released: boolean } {
  const reached = conf.releasedWhen.filter((b) => (p.reached ?? []).includes(b));
  const missing = conf.releasedWhen.filter((b) => !reached.includes(b));
  return { reached, missing, released: !!p.released || (conf.releasedWhen.length > 0 && !missing.length) };
}

export type FollowUp = { kind: "reopened"; stage: "triage" | "fix" } | { kind: "noted" } | { kind: "rejected"; reason: string };
/**
 * 流水线任务收到一句新话（人在任务里说、主会话 continue_task、主助手追加）怎么办：
 * 已上线 → 拒绝（新需求开新任务）；跑着 → 记下，后面每段带上；查询答完了 → 从判断重来；待上线 / 停下 → 从修改重来。
 * 直接改 p，返回怎么处理的
 */
export function reopenForFollowUp(p: PipelineState, text: string, conf: PipelineConf, at = new Date().toISOString()): FollowUp {
  const t = text.trim();
  if (!t) return { kind: "rejected", reason: "内容为空" };
  if (p.released) return { kind: "rejected", reason: "这个任务已经上线了，不再接新需求；新需求请开新任务" };
  if (p.status === "running") { (p.addenda ??= []).push({ at, text: t.slice(0, 4000) }); return { kind: "noted" }; }
  const stage = p.status === "answered" ? "triage" : "fix";
  const model = conf.stages[stage].model;
  p.runs.push({ stage, n: p.runs.filter((r) => r.stage === stage).length + 1, startedAt: at, followUp: t.slice(0, 8000), note: `追加：${t.slice(0, 60)}`, ...(model ? { model } : {}) });
  Object.assign(p, { status: "running" as const, note: undefined, chatSince: undefined });
  return { kind: "reopened", stage };
}

/**
 * 人在任务页直接说的话要不要接着当前会话聊：查询 / 调研答完了（answered）就接着最后那一段的会话问，上下文都在，
 * 不再从「判断」开新会话重查一遍（2026-11-09 用户反馈：每次追问都在重新构造上下文）。人点「按流水线改」（reopen）才重新入线。
 * 只管人在任务页说的话：主会话转达、主助手追加、PR 评论这些转述照旧走 reopenForFollowUp
 */
export const chatsInSession = (p: PipelineState | undefined | null, reopen = false): boolean => !!p && p.status === "answered" && !p.released && !reopen;
/** 进对话模式的第一句随轮带给 agent 的说明（之后不再带） */
export const CHAT_NOTICE = "流水线这一轮已经结束，下面是用户在这个会话里接着追问：基于上面已经查到的内容直接回答，不要再输出 ownward-stage 块。追问如果要改仓库代码，先说清楚要改什么、改哪些文件，不要直接动手；要改由用户点「按流水线改」，Ownward 会重新走流水线";
