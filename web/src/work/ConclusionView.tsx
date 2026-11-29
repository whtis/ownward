// 结论：一眼看到「办成什么样了」。
// - 改代码的流水线任务：节点条（可点，点开看那一段的产物：方案 / 改动文件 / 自测 / 评审意见）+ 总览块（方案 / 改动 / 自测 / 评审 / PR / 上线）；
// - 没走流水线的任务：直接渲染最终答复 markdown；（W6 起有会话的一件事主区用 ReportCard，这里只剩 ask / PR 卡与没有会话模型时的兜底；PipelineDetails 供汇报卡折叠用）
// - 线程卡（kind thread）：只渲染这一问与它的回答——同一个会话里人问过别的事，不能串进来；
// - 主助手没派出去的一问（ask）/ PR 卡：卡片本身就是结论。
// 产物字段与渲染口径搬自 旧 web/board.js（bddOverviewHtml / bddRunHtml / bddArtifactsHtml / bddTimelineHtml）。
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { durationText, formatTime } from "../time.ts";
import type { PipelineDetail, PipelineRunView, WorkItem, WorkItemDetailResponse } from "../types.ts";
import { Md, Nodes } from "./bits.tsx";
import { assistantName } from "../state/assistant-name.ts";

const OUTCOME: Record<string, string> = { done: "完成", failed: "失败", interrupted: "被打断", unknown: "结果未知", cancelled: "没下发" };
const ROUTE: Record<string, string> = { answer: "直接回答", do: "不改代码，办完", simple: "小改动", code: "正式改代码" };
const dur = (a: string, b: string) => durationText((Date.parse(b) || 0) - (Date.parse(a) || 0), t);
export const isCodePipeline = (pl: PipelineDetail | null | undefined): pl is PipelineDetail => !!pl && pl.route !== "answer" && pl.route !== "do";

type Art = {
  route?: string; reason?: string; plan?: string; verify?: string[]; summary?: string; files?: string[];
  verdict?: { passed: boolean; failed: string[] } | string; noTests?: boolean; failures?: string[];
  issues?: { file: string; problem: string; fix: string }[]; declined?: { issue: string; why: string }[];
  settled?: string[]; criteria?: { id: string; check: string }[];   // 方案段：已定事项、验收标准
  acceptance?: { id: string; status: string; evidence: string }[]; drift?: { what: string; where: string }[];   // 评审段：逐条判定、被改回去的
};
const AC: Record<string, [string, string]> = { pass: ["成立", "ok"], fail: ["不成立", "bad"], uncovered: ["看不出", "warn"] };
/** 「验收 4/6 成立 · 2 条看不出」 */
const tally = (a: Art["acceptance"]) => {
  if (!a?.length) return "";
  const n = (s: string) => a.filter((x) => x.status === s).length;
  return [t("验收 {0}/{1} 成立", n("pass"), a.length), n("fail") && t("{0} 条不成立", n("fail")), n("uncovered") && t("{0} 条看不出", n("uncovered"))].filter(Boolean).join(" · ");
};

function Artifacts({ a }: { a: Art }) {
  const list = (xs: string[]) => <ul class="nx-art-list mono">{xs.map((x, i) => <li key={i}>{x}</li>)}</ul>;
  const sect = (h: string, items: ComponentChildren[] | undefined) => items?.length ? <div class="nx-art"><div class="nx-art-h">{h}</div><ul class="nx-art-list">{items}</ul></div> : null;
  return (
    <>
      {a.route && <div class="nx-kv"><b>{t("路线")}</b><span>{t(ROUTE[a.route] || a.route)}{a.reason ? ` · ${a.reason}` : ""}</span></div>}
      {a.plan && <div class="nx-art"><div class="nx-art-h">{t("方案")}</div><Md text={a.plan} /></div>}
      {a.verify?.length ? <div class="nx-art"><div class="nx-art-h">{t("要跑的测试")}</div>{list(a.verify)}</div> : null}
      {sect(t("已定事项"), a.settled?.map((x, i) => <li key={i}>{x}</li>))}
      {sect(t("验收标准"), a.criteria?.map((x) => <li key={x.id}><b>{x.id}</b> {x.check}</li>))}
      {a.summary && <div class="nx-kv"><b>{t("做了什么")}</b><span>{a.summary}</span></div>}
      {a.files?.length ? <div class="nx-art"><div class="nx-art-h">{t("改了 {0} 个文件", a.files.length)}</div>{list(a.files)}</div> : null}
      {a.verdict && typeof a.verdict === "object" && <div class="nx-kv" data-tone={a.verdict.passed ? "ok" : "bad"}><b>{t("自测")}</b><span>{a.verdict.passed ? t("通过（真跑过）") : t("没过：{0}", a.verdict.failed.join("、"))}</span></div>}
      {a.noTests && <div class="nx-kv"><b>{t("自测")}</b><span>{t("项目没有可跑的测试")}</span></div>}
      {a.failures?.length ? <div class="nx-art"><div class="nx-art-h">{t("失败的用例")}</div>{list(a.failures)}</div> : null}
      {typeof a.verdict === "string" && <div class="nx-kv" data-tone={a.verdict === "pass" ? "ok" : "warn"}><b>{t("评审")}</b><span>{a.verdict === "pass" ? t("通过") : a.issues?.length ? t("要改 {0} 条", a.issues.length) : t("要改")}</span></div>}
      {sect(t("已定事项被改回去"), a.drift?.map((x, i) => <li key={i} data-tone="bad">{x.what} <code>{x.where}</code></li>))}
      {sect(tally(a.acceptance), a.acceptance?.map((x) => <li key={x.id} data-tone={AC[x.status]?.[1]}><b>{x.id}</b> {t(AC[x.status]?.[0] ?? x.status)} <span class="nx-dim">{x.evidence}</span></li>))}
      {a.issues?.length ? <ol class="nx-issues">{a.issues.map((x, i) => <li key={i}>{x.file && <code>{x.file}</code>} {x.problem}{x.fix && <div class="nx-dim">{t("建议：{0}", x.fix)}</div>}</li>)}</ol> : null}
      {a.declined?.length ? <div class="nx-art"><div class="nx-art-h">{t("没改的意见")}</div><ul class="nx-art-list">{a.declined.map((x, i) => <li key={i}>{x.issue} — {x.why}</li>)}</ul></div> : null}
    </>
  );
}

function Run({ r }: { r: PipelineRunView }) {
  const meta = [r.n > 1 ? t("第 {0} 轮", r.n) : "", r.model, dur(r.startedAt, r.endedAt), r.endedAt ? t(OUTCOME[r.outcome] || r.outcome) : t("进行中")].filter(Boolean).join(" · ");
  const hasArt = r.artifacts && Object.keys(r.artifacts).length > 0;
  return (
    <section class="nx-run-card" data-outcome={r.endedAt ? r.outcome : "running"}>
      <div class="nx-run-card-h"><b>{t(r.label)}</b><span class="nx-dim">{meta}</span></div>
      {r.followUp && <div class="nx-note">{t("追加：")}{r.followUp}</div>}
      {r.note && <div class="nx-note">{r.note}</div>}
      <Artifacts a={r.artifacts as Art} />
      {r.summary && <details class="nx-run-sum" open={!hasArt}><summary>{t("这一段的回复")}</summary><Md text={r.summary} /></details>}
    </section>
  );
}

function OverviewBox({ stage, head, onPick, children }: { stage: string; head: string; onPick: (stage: string) => void; children: ComponentChildren }) {
  return <button type="button" class="nx-box" onClick={() => onPick(stage)}><div class="nx-box-h">{head}</div><div class="nx-box-b">{children}</div></button>;
}

function Overview({ pl, onPick }: { pl: PipelineDetail; onPick: (stage: string) => void }) {
  const last = (pred: (r: PipelineRunView) => boolean) => [...pl.runs].reverse().find((r) => pred(r) && r.endedAt);
  const plan = last((r) => r.stage === "plan"), impl = last((r) => r.stage === "implement" || r.stage === "fix"), test = last((r) => r.stage === "test"), review = last((r) => r.stage === "review");
  const reviews = pl.runs.filter((r) => r.stage === "review" && r.endedAt).length;
  const ta = (test?.artifacts || {}) as Art, ra = (review?.artifacts || {}) as Art, ia = (impl?.artifacts || {}) as Art, pa = (plan?.artifacts || {}) as Art;
  const testText = !test ? "" : ta.verdict && typeof ta.verdict === "object" ? (ta.verdict.passed ? t("通过（真跑过）") : t("没过：{0}", ta.verdict.failed.join("、"))) : ta.noTests ? t("项目没有可跑的测试") : t(OUTCOME[test.outcome] || "");
  const reviewText = !review ? "" : ra.verdict === "pass" ? t("通过") : ra.verdict === "changes" ? t("要改 {0} 条", ra.issues?.length || 0) : t(OUTCOME[review.outcome] || "");
  const rel = pl.release || {}, reached = new Set(rel.reached || []), prUrl = safeUrl(pl.prUrl);
  const boxes = [
    pa.plan ? <OverviewBox onPick={onPick} key="plan" stage="plan" head={t("方案")}><div class="nx-clamp"><Md text={pa.plan} /></div></OverviewBox> : pl.route === "simple" ? <OverviewBox onPick={onPick} key="plan" stage="triage" head={t("方案")}>{t("小改动，没有单独写方案")}</OverviewBox> : null,
    impl ? <OverviewBox onPick={onPick} key="impl" stage={impl.stage} head={t("改动")}>{ia.summary || impl.summary.replace(/\s+/g, " ").slice(0, 200) || t("已提交")}{ia.files?.length ? <div class="nx-dim">{t("{0} 个文件", ia.files.length)}</div> : null}</OverviewBox> : null,
    test ? <OverviewBox onPick={onPick} key="test" stage="test" head={t("自测")}>{testText}</OverviewBox> : null,
    review ? <OverviewBox onPick={onPick} key="review" stage="review" head={reviews > 1 ? t("评审 · {0} 轮", reviews) : t("评审")}>{reviewText}{ra.acceptance?.length ? <div data-tone={ra.acceptance.every((x) => x.status === "pass") ? "ok" : "warn"}>{tally(ra.acceptance)}</div> : null}{review.model && <div class="nx-dim">{review.model}</div>}</OverviewBox> : null,
    prUrl ? <a key="pr" class="nx-box" href={prUrl} target="_blank" rel="noopener"><div class="nx-box-h">PR</div><div class="nx-box-b mono">{prUrl.replace(/^https:\/\/github\.com\//, "")}{pl.base && <div class="nx-dim">{t("目标 {0}", pl.base)}{pl.integrated ? t(" · 已合") : ""}</div>}</div></a> : null,
    pl.status === "done" && (rel.releasedWhen || []).length ? <div key="rel" class="nx-box" data-static="true"><div class="nx-box-h">{t("上线")}</div><div class="nx-box-b">{(rel.releasedWhen || []).map((b, i) => <span key={b}>{i > 0 && " → "}<span class="nx-br mono" data-on={reached.has(b) || pl.released ? "true" : undefined}>{b}</span></span>)}{pl.released && <div class="nx-dim">{t("已上线")}</div>}</div></div> : null,
  ].filter(Boolean);
  return boxes.length ? <div class="nx-boxes">{boxes}</div> : <div class="nx-state">{t("流水线刚开始，第一段的结论出来后显示在这里")}</div>;
}

function Timeline({ pl, onPick }: { pl: PipelineDetail; onPick: (stage: string) => void }) {
  return (
    <ol class="nx-tl">
      {pl.runs.map((r, i) => (
        <li key={i} data-outcome={r.endedAt ? r.outcome : "running"}>
          <span class="mono nx-dim">{formatTime(r.startedAt, "time")}</span>
          <span><button type="button" class="nx-tl-stage" onClick={() => onPick(r.stage)}>{t(r.stage === "ship" ? "PR" : r.label)}{r.n > 1 ? ` ×${r.n}` : ""}</button> <span class="nx-dim">{[r.model, dur(r.startedAt, r.endedAt) || (r.endedAt ? "" : t("进行中"))].filter(Boolean).join(" · ")}</span></span>
        </li>
      ))}
      {(pl.addenda || []).map((x, i) => <li key={`a${i}`}><span class="mono nx-dim">{formatTime(x.at, "time")}</span><span>{t("补充：{0}", String(x.text || "").replace(/\s+/g, " ").slice(0, 100))}</span></li>)}
    </ol>
  );
}

export function ConclusionView({ item, data, loading, error }: { item: WorkItem; data: WorkItemDetailResponse | null; loading: boolean; error: string }) {
  if (item.kind === "pr") {
    const url = safeUrl(item.links?.url);
    return (
      <div class="nx-concl">
        <div class="nx-final"><div class="nx-concl-k">{t(item.reason || "请你 Review")}</div><div class="nx-concl-title">{item.title}</div>
          {url && <a class="nx-btn" href={url} target="_blank" rel="noopener">{t("去 GitHub")} ›</a>}</div>
      </div>
    );
  }
  if (item.kind === "ask") return (
    <div class="nx-concl">
      <div class="nx-final">
        <div class="nx-concl-k">{t("你问 {0} 的", assistantName())}</div><div class="nx-concl-title">{data?.ask || item.title}</div>
        {item.conclusion ? <Md text={item.conclusion} class="nx-doc" /> : <div class="nx-dim">{t(item.reason || "还没有安排")}</div>}
        <div class="nx-dim">{t("在下面的输入框补一句会发给 {0}；要交给哪个角色，", assistantName())}<button type="button" class="nx-link" onClick={() => navigate({ item: "assistant" })}>{t("在主助手对话里选")}</button></div>
      </div>
    </div>
  );
  if (!data?.item) return <div class="nx-state" data-state={error ? "error" : "loading"}>{error || (loading ? t("正在载入…") : t("还没有结论"))}</div>;
  const it = data.item, pl = it.pipeline;
  // 线程：只这一问的问与答（服务端 thread.messages 只有 user / assistant，取最后一条 assistant 当这一问的回答）
  if (data.thread) {
    const th = data.thread, answer = [...th.messages].reverse().find((m) => m.role === "assistant");
    return (
      <div class="nx-concl">
        <div class="nx-q"><div class="nx-msg-who">{t("我")} <span class="mono">{formatTime(th.startedAt, "short")}</span></div><div class="nx-msg-text">{th.ask}</div></div>
        {answer ? <div class="nx-final"><Md text={answer.text} class="nx-doc" /></div> : <div class="nx-state">{t(item.column === "running" ? "还在办，办完结论会出现在这里" : "这一问还没有回答")}</div>}
      </div>
    );
  }
  if (!isCodePipeline(pl)) {
    const text = data.report || it.final;
    return (
      <div class="nx-concl">
        {text ? <div class="nx-final"><Md text={text} class="nx-doc" /></div> : <div class="nx-state">{t(it.turn === "running" ? "还在办，办完结论会出现在这里" : "还没有结论")}</div>}
      </div>
    );
  }
  return <div class="nx-concl"><PipelineDetails pl={pl} /></div>;
}

/** 改代码流水线的各段产物：节点条（可点，点开看那一段的方案 / 改动文件 / 自测 / 评审意见）+ 总览块 + 时间线。W6 起折在汇报卡底下（ReportCard） */
export function PipelineDetails({ pl }: { pl: PipelineDetail }) {
  const [sel, setSel] = useState("");
  const runs = sel ? pl.runs.filter((r) => r.stage === sel).reverse() : [];
  const pick = (stage: string) => setSel(sel === stage ? "" : stage);
  return (
    <div class="nx-pl-details">
      <Nodes nodes={pl.nodes} selected={sel} onPick={pick} canPick={(n) => pl.runs.some((r) => r.stage === n.stage)} />
      {sel
        ? <div class="nx-sel"><div class="nx-sel-h"><b>{t((pl.runs.find((r) => r.stage === sel) || { label: "" }).label)}</b><button type="button" class="nx-btn sm ghost" onClick={() => setSel("")}>{t("回到总览")}</button></div>{runs.map((r, i) => <Run key={i} r={r} />)}</div>
        : <Overview pl={pl} onPick={pick} />}
      <details class="nx-tl-wrap"><summary>{t("时间线")}</summary><Timeline pl={pl} onPick={pick} /></details>
    </div>
  );
}
