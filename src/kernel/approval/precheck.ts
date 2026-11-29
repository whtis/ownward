// Codex 预审：一条 bash / tool 审批变成 pending、approval.precheck.enabled 开着时，异步起一次只读的
// `codex exec --sandbox read-only --skip-git-repo-check --ephemeral -C <任务 cwd>`，让它看一眼命令 / 入参，回一段严格 JSON
// { risk, summary, concerns }，写到 Decision.precheck 上给坞里的人看。
//
// ⚠ 预审只是参考：它的结论**绝不**参与判定链（judge）、不自动放行、不自动拒绝，也不影响 rememberLimit。
//   放行与否永远只由策略 / 规则 / 档位 / 人来定（AGENTS.md 红线 4 的四道人工门更不用说——拍板根本不预审）。
//
// 纯逻辑（提示词、解析、限流）在这里；起进程与写回在 service.ts（deps.precheck 可注入假的执行器，测试不跑真 codex）。
import type { Decision, DecisionPrecheck } from "./decision.ts";

export const PRECHECK_TIMEOUT_SEC_DEFAULT = 45;
/** 同时最多跑几个 codex，多的排队 */
export const PRECHECK_CONCURRENCY = 2;
const SUMMARY_MAX = 60, CONCERNS_MAX = 5, CONCERN_MAX = 120;

export interface PrecheckExecArgs { bin: string; argv: string[]; cwd: string; input: string; timeoutMs: number }
/** 返回退出码与 stdout；code = 124 或 timedOut = 超时（util.run 的约定：超时会杀进程并回 124） */
export type PrecheckExec = (a: PrecheckExecArgs) => Promise<{ code: number; stdout: string; stderr?: string; timedOut?: boolean }>;

/** 只预审工具调用：提问没有可审的东西，拍板是人工门（不让模型先给意见） */
export const precheckable = (d: Pick<Decision, "kind" | "state">) => d.state === "pending" && (d.kind === "bash" || d.kind === "tool");

export function precheckArgv(bin: string, cwd: string): string[] {
  return [bin, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", cwd, "-"];
}

export function precheckPrompt(d: Decision, cwd: string): string {
  const what = d.kind === "bash" ? `Bash 命令：\n${d.subject.command ?? ""}` : `工具 ${d.subject.toolName} 的调用：\n${d.subject.brief}`;
  const why = d.policy?.why ? `\n审批策略的判定：${d.policy.verdict} —— ${d.policy.why}` : "\n审批策略没有判定（不在已记住的授权里）。";
  return [
    "你是代码审批的预审员。一个 coding agent 想执行下面这个操作，正在等人批准。你只读、不改任何文件。",
    "看一眼它会做什么、可能造成什么后果（数据丢失、越界写、推送到受保护分支、泄露密钥、联网下载执行……），给人一句参考意见。",
    "", what, `\n工作目录：${cwd}`, why, "",
    `只回一段严格 JSON，不要 markdown 代码块、不要任何其它文字：{"risk":"low"|"medium"|"high","summary":"<一句话，不超过 ${SUMMARY_MAX} 字>","concerns":["…"]}`,
  ].join("\n");
}

/** 严格 JSON：整段 trim 后 JSON.parse；容忍外面包了 ```json 代码块（模型常这么干），别的一律当失败 */
export function parsePrecheck(stdout: string, at: string, model?: string): DecisionPrecheck {
  let raw = stdout.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(raw);
  if (fence) raw = fence[1]!.trim();
  let j: any;
  try { j = JSON.parse(raw); } catch { return { by: "codex", error: "预审没有回 JSON", at }; }
  const risk = j?.risk;
  if (risk !== "low" && risk !== "medium" && risk !== "high") return { by: "codex", error: "预审回的 risk 不是 low / medium / high", at };
  const summary = typeof j.summary === "string" ? j.summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_MAX) : "";
  if (!summary) return { by: "codex", error: "预审没有给 summary", at };
  const concerns = Array.isArray(j.concerns) ? j.concerns.filter((c: unknown): c is string => typeof c === "string" && !!c.trim()).map((c: string) => c.trim().slice(0, CONCERN_MAX)).slice(0, CONCERNS_MAX) : [];
  return { by: "codex", ...(model ? { model } : {}), risk, summary, ...(concerns.length ? { concerns } : {}), at };
}

/** 最多 n 个同时跑，多的按到达顺序排队 */
export function createLimiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => { if (active >= n) return; const go = queue.shift(); if (go) { active++; go(); } };
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        queue.push(() => { fn().then(resolve, reject).finally(() => { active--; next(); }); });
        next();
      });
    },
    get active() { return active; },
    get queued() { return queue.length; },
  };
}
