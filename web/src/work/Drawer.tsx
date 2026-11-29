// 面板（⌘J；DESIGN.md §6 / §7）：过程 / 改动 / 任务 / 检查四页。≥1024px 常驻右侧 384（320 – 45vw，先于主区让步），窄屏是浮层（Esc 关）。
// 开着哪页、看哪一轮都在地址里（drawer= / turn=；人关了写 drawer=off）；⌘⇧1/2/3/4 切页绑在 Item 上。
// 页签尾随：过程 ⚠n（最近一轮出错数，规则 12：常驻、标红）、改动 diffstat（/api/dev/repo 的 diff --stat）、检查 n/n（可发布判据）。
// 改动页：范围分段 本轮（GET /api/dev/repo/turns 按时间窗对上的那一轮的精确改动，turns.ts；对不上 / 拿不到时退回「会话里认出的编辑 × 任务 diff」并写明是推测）/ 本任务（GET /api/dev/repo/diff）/ 对 main（GET /api/gh/pr/diff，要先有 PR）；
//   按文件 diffstat，点开 diff 块，块底「评论这一行」把 `> 文件:行` 引进输入框。没有的记录照实说，不编。
// 任务页：读数（状态 / 任务号 / 角色 / 项目 / 引擎 · 模型 · 深度 / 分支 / 目录 / ctx / 额度 / 审批档位）+ 操作（中断 / 输入权 / 分叉 / 接力 / 分享）。
//   审批档位与记住的规则搬去了 设置 · 审批（旧「审批」页由请求坞取代）。检查页：verify / 测试 / 评审 / 预发布 / PR CI 各一行。
import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { getJSON, type ApiError } from "../api.ts";
import { diffStatOf, parseStatLine, parseUnifiedDiff, quoteLine, repoSlugOf, type DiffFile, type DiffHunk, type DiffLine } from "../conversation/diff.ts";
import { safeUrl } from "../conversation/md.ts";
import { segmentEdits } from "../conversation/split.ts";
import { pickSegment, latestErrors, type ConvModel } from "../conversation/view-model.ts";
import { t } from "../i18n.ts";
import { toastImportError } from "../lazy.tsx";
import { navigate, route, type DrawerTab } from "../router.ts";
import { closeDrawer, openDrawer, panelTab, wide } from "../state/drawer.ts";
import { toast } from "../state/toast.ts";
import type { DevMessages, WorkItem, WorkItemDetail, WorkItemDetailResponse } from "../types.ts";
import { modeLabel } from "./decision-model.ts";
import { control, interrupt, repoAct } from "./actions.ts";
import { allVerifications, checkRows, checksApply, checksSummary, editedFiles } from "./card-model.ts";
import type { WorkItemX } from "./list-model.ts";
import { insertIntoComposer } from "./Composer.tsx";
import { CtxPill, UsagePill } from "./meters.tsx";
import { ProcessView } from "./ProcessView.tsx";
import { loadRepo, repoErrorText, repoOf } from "./repo-state.ts";
import { forkSession, LazyHandoff } from "../new/relay-entry.tsx";
import { SandboxSwitch, TaskExtras } from "./gaps.tsx";
import { openRepo } from "./task-actions.ts";
import { loadTurnDiff, loadTurns, turnDiffKey, turnDiffOf, turnViewFor, type TurnFile, type TurnSummary } from "./turns.ts";
// 分享浮层的样式在 web/src/styles.ts（入口带出成 main.css）：懒加载 chunk 里 import 的 CSS 被拆成 chunk-*.css 后没人加载

// 分享（W4）：分享浮层是 import()（share/ShareSheet.tsx，不进 main.js）。划选要在 mousedown 时记下——点按钮那一下有的浏览器会把选区清掉
let shareRange: Range | null = null;
const currentRange = () => { const sel = getSelection(); return sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null; };
async function openShareFor(item: WorkItem, dev: DevMessages, task: WorkItemDetail | null) {
  const range = shareRange || currentRange(); shareRange = null;
  try {
    const m = await import("../share/ShareSheet.tsx");
    m.openShare({ title: String(item.title || task?.task || "").split("\n")[0].slice(0, 120), project: item.who?.project || task?.project || "",
      provider: [dev.backend || dev.providerId, dev.model].filter(Boolean).join(" · "), messages: dev.messages || [], omitted: dev.omitted || 0, range });
  } catch (e) { toastImportError("分享没载进来：{0}", e); }
}

const DS = ({ add, del }: { add: number; del: number }) => <span class="nx-ds"><span class="p">+{add}</span> <span class="m">−{del}</span></span>;

/* ---------------- 任务页 ---------------- */
function TaskPane({ item, dev, task, roleSkill, sessionId }: { item: WorkItem; dev: DevMessages; task: WorkItemDetail | null; roleSkill?: WorkItemDetailResponse["roleSkill"]; sessionId: string }) {
  const running = dev.turn === "running", waiting = (dev.pending || []).length > 0;
  const st = running ? (waiting ? "等你处理" : "正在工作") : task?.status === "running" ? "空闲" : task?.status === "exited" ? (task.exitCode === 0 ? "完成" : "已结束") : "空闲";
  const rows: [string, string, string?][] = [
    ["状态", t(st), waiting ? "ask" : running ? "run" : ""],
    ["任务", sessionId],
    ["角色", item.who?.roleName || task?.roleName || ""],
    ["项目", item.who?.project || task?.project || ""],
    ["引擎", [dev.backend || dev.providerId, dev.model, dev.effort].filter(Boolean).join(" · ")],
    ["分支", task?.branch || ""],
    ["目录", dev.cwd || ""],
  ];
  const ctl = dev.control ?? "ownward";
  const [relay, setRelay] = useState<"" | "fork" | "handoff">("");
  const codex = (dev.backend || dev.providerId) === "codex";
  return (
    <div class="nx-pane">
      <dl class="nx-kvlist">
        {rows.filter(([, v]) => v).map(([k, v, tone]) => <Fragment key={k}><dt>{t(k)}</dt><dd data-st={tone || undefined} class={k === "任务" || k === "分支" || k === "目录" ? "mono" : undefined}>{v}</dd></Fragment>)}
        <dt>{t("上下文")}</dt><dd><CtxPill dev={dev} /></dd>
        <dt>{t("额度")}</dt><dd><UsagePill provider={dev.backend || dev.providerId || ""} /></dd>
        {!codex && <><dt>{t("审批")}</dt><dd>{t(modeLabel(dev.approvalMode || (dev.fullAccess ? "all-access" : "ask")))} · <a class="nx-link" href="/?tab=settings&item=approvals" onClick={(e) => { e.preventDefault(); navigate({ tab: "settings", item: "approvals" }); }}>{t("设置 · 审批")}</a></dd></>}
      </dl>
      {codex && <SandboxSwitch dev={dev} sessionId={sessionId} />}
      <div class="nx-pane-sec">{t("操作")}</div>
      <div class="nx-pane-acts">
        {running && <button type="button" class="nx-btn sm danger" onClick={() => void interrupt(sessionId)}>{t("中断本轮")}</button>}
        {ctl === "ownward" && <button type="button" class="nx-btn sm ghost" onClick={() => void control(sessionId, "release")}>{t("释放输入权")}</button>}
        {ctl !== "ownward" && <button type="button" class="nx-btn sm" onClick={() => void control(sessionId, "take")}>{t("接管输入")}</button>}
        <button type="button" class="nx-btn sm ghost" disabled={relay === "fork"} title={t("带着完整上下文新开一个会话，原会话不受影响")} onClick={async () => { setRelay("fork"); await forkSession(sessionId); setRelay(""); }}>{t(relay === "fork" ? "分叉中…" : "分叉")}</button>
        <span class="nx-pop-anchor"><button type="button" class="nx-btn sm ghost" aria-expanded={relay === "handoff"} title={t("换一家引擎接着做：原会话保留")} onClick={() => setRelay(relay === "handoff" ? "" : "handoff")}>{t("接力到另一引擎…")}</button>
          {relay === "handoff" && <LazyHandoff sessionId={sessionId} dev={dev} onClose={() => setRelay("")} />}</span>
        <button type="button" class="nx-btn sm ghost" title={t("点选几条消息（或先在对话里划选一段），生成一张分享图片")}
          onMouseDown={() => { shareRange = currentRange(); }} onClick={() => void openShareFor(item, dev, task)}>{t("分享")}</button>
      </div>
      <TaskExtras dev={dev} sessionId={sessionId} />
    </div>
  );
}

/* ---------------- 改动页 ---------------- */
type Scope = "turn" | "task" | "main";
type DiffLoad = { key: string; files: DiffFile[]; err: string; empty: boolean };
const SCOPES: { key: Scope; label: string }[] = [{ key: "turn", label: "本轮" }, { key: "task", label: "本任务" }, { key: "main", label: "对 main" }];
const matchFile = (files: DiffFile[], p: string) => files.find((f) => f.path === p || p.endsWith(`/${f.path}`) || f.path.endsWith(`/${p}`));

function DiffBlock({ file, hunk }: { file: DiffFile; hunk: DiffHunk }) {
  const [sel, setSel] = useState<DiffLine | null>(null);
  const range = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/.exec(hunk.header);
  return (
    <div class="nx-diff">
      <div class="nx-diff-h mono"><span class="nx-diff-file">{file.path}</span><span class="nx-dim">{range ? `@@ ${range[1]} → ${range[2]}` : hunk.header}</span></div>
      <div class="nx-diff-lines mono">
        {hunk.lines.map((l, i) => (
          <button type="button" key={i} class="nx-dl" data-t={l.t} data-on={sel === l ? "true" : undefined} title={t("选这一行，再点「评论这一行」")} onClick={() => setSel(sel === l ? null : l)}>
            <span class="nx-dl-no">{l.newNo ?? l.oldNo ?? ""}</span><span class="nx-dl-t">{l.t}{l.text}</span>
          </button>
        ))}
      </div>
      <div class="nx-diff-foot">
        <button type="button" class="nx-btn sm ghost" data-act="quote-line" onClick={() => { insertIntoComposer(quoteLine(file.path, sel, hunk)); }}>{t("评论这一行")}</button>
        <span class="nx-dim">{t("评论会作为引用进入下一条追问")}</span>
      </div>
    </div>
  );
}

function FileRow({ file, path }: { file: DiffFile | null; path: string }) {
  const [open, setOpen] = useState(false);
  const can = !!file && file.hunks.length > 0;
  return (
    <div class="nx-file-wrap">
      <button type="button" class="nx-file" data-on={open ? "true" : undefined} disabled={!can} aria-expanded={can ? open : undefined} onClick={() => setOpen(!open)} title={!file ? t("任务 diff 里没有这个文件（可能已提交并合并，或改动已撤回）") : file.binary ? t("二进制文件") : file.untracked ? t("未跟踪的新文件") : undefined}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2.8h7l3.2 3.2v11.2H5z" /></svg>
        <span class="nx-file-p mono">{file?.path || path}</span>
        {file ? (file.binary ? <span class="nx-dim">{t("二进制")}</span> : file.untracked ? <span class="nx-dim">{t("新文件")}</span> : <DS add={file.add} del={file.del} />) : <span class="nx-dim">—</span>}
      </button>
      {open && file && file.hunks.map((h, i) => <DiffBlock key={i} file={file} hunk={h} />)}
    </div>
  );
}

/** 本轮（精确）的一行：diffstat 来自 turns 接口；点开才拉这一轮的 diff（?turn=<commandId>），从里面切出这个文件的块 */
function TurnFileRow({ sessionId, turn, file, diffKey }: { sessionId: string; turn: TurnSummary; file: TurnFile; diffKey: string }) {
  const [open, setOpen] = useState(false);
  const d = turnDiffOf(sessionId, turn.commandId), ready = !!d && d.key === diffKey;
  const df = ready && !d.err ? matchFile(d.files, file.path) || null : null;
  return (
    <div class="nx-file-wrap">
      <button type="button" class="nx-file" data-on={open ? "true" : undefined} aria-expanded={open} title={file.status === "A" ? t("新文件") : file.status === "D" ? t("已删除") : undefined}
        onClick={() => { if (!open) void loadTurnDiff(sessionId, turn, diffKey); setOpen(!open); }}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2.8h7l3.2 3.2v11.2H5z" /></svg>
        <span class="nx-file-p mono">{file.path}</span>
        <DS add={file.add} del={file.del} />
      </button>
      {open && (!ready ? <div class="nx-state">{t("正在载入改动…")}</div>
        : d.err ? <div class="nx-state" data-state="error">{t(repoErrorText(d.err))}</div>
        : df && df.hunks.length ? df.hunks.map((h, i) => <DiffBlock key={i} file={df} hunk={h} />)
        : <div class="nx-dim">{t(df?.binary ? "二进制文件" : "这一轮的 diff 里没有这个文件的内容（可能被截断）")}</div>)}
    </div>
  );
}

function ChangesPane({ model, sessionId, turnKey, scope, setScope }: { model: ConvModel; sessionId: string; turnKey: number | null; scope: Scope; setScope: (s: Scope) => void }) {
  const [taskDiff, setTaskDiff] = useState<DiffLoad | null>(null), [prDiff, setPrDiff] = useState<DiffLoad | null>(null), [busy, setBusy] = useState(false);
  const entry = repoOf(sessionId), repo = entry?.status || null, pr = repo?.pr || null;
  useEffect(() => { void loadRepo(sessionId); }, [sessionId]);
  // 任务 diff：本轮 / 本任务都要（本轮的 diff 块从里面挑文件）；仓库一变（dirty / diffStat）就重拉
  const taskKey = `${sessionId}|${repo?.dirty ?? ""}|${repo?.diffStat ?? ""}`;
  useEffect(() => {
    if (scope === "main" || taskDiff?.key === taskKey) return;
    let gone = false;
    getJSON<{ ok: boolean; text?: string; msg?: string }>(`/api/dev/repo/diff?id=${encodeURIComponent(sessionId)}`).then((r) => {
      if (gone) return;
      if (!r.ok) { setTaskDiff({ key: taskKey, files: [], err: r.msg || t("diff 获取失败"), empty: false }); return; }
      const files = parseUnifiedDiff(r.text || "");
      setTaskDiff({ key: taskKey, files, err: "", empty: !files.length });
    }, (e) => { if (!gone) setTaskDiff({ key: taskKey, files: [], err: (e as ApiError).message, empty: false }); });
    return () => { gone = true; };
  }, [scope, taskKey]);
  // 按轮的改动：页面一开就拉（页签尾随也读它）；仓库读数、段数、在跑与否一变就重拉——在跑的任务这一轮的终点在动
  const turnsKey = `${taskKey}|${model.segs.length}|${model.running ? 1 : 0}`;
  useEffect(() => { void loadTurns(sessionId, turnsKey); }, [sessionId, turnsKey]);
  const slug = repoSlugOf(pr?.url), prKey = pr ? `${slug}#${pr.number}` : "";
  useEffect(() => {
    if (scope !== "main" || !pr || !slug || prDiff?.key === prKey) return;
    let gone = false;
    getJSON<{ ok: boolean; text?: string; msg?: string }>(`/api/gh/pr/diff?repo=${encodeURIComponent(slug)}&num=${pr.number}`).then((r) => {
      if (gone) return;
      if (!r.ok) { setPrDiff({ key: prKey, files: [], err: r.msg || t("diff 获取失败"), empty: false }); return; }
      const files = parseUnifiedDiff(r.text || "");
      setPrDiff({ key: prKey, files, err: "", empty: !files.length });
    }, (e) => { if (!gone) setPrDiff({ key: prKey, files: [], err: (e as ApiError).message, empty: false }); });
    return () => { gone = true; };
  }, [scope, prKey]);

  const act = async (action: "commit" | "push" | "pr") => {
    let msg: string | undefined;
    if (action === "commit") { msg = prompt(t("commit message：")) || ""; if (!msg.trim()) return; }
    setBusy(true);
    try { await repoAct(sessionId, action, msg); await loadRepo(sessionId, true); } finally { setBusy(false); }
  };
  const k = pickSegment(model, turnKey);
  const tv = turnViewFor(model.msgs, model.segs, k, sessionId);
  const turnFiles = k >= 0 && model.segs[k] ? segmentEdits(model.msgs, model.segs[k]) : [];
  const cur = scope === "main" ? prDiff : taskDiff;
  // 仓库读不出（典型：worktree 已清理）：repo 与 diff 两个接口抛的是同一件事，只画一段错误，三个范围都显示它（PR 也无从得知）
  const repoErr = !repo && entry?.error ? entry.error : "";
  const loading = scope === "main" ? (!!pr && !!slug && prDiff?.key !== prKey) : taskDiff?.key !== taskKey;
  let body;
  if (repoErr) {
    body = <div class="nx-state" data-state="error">{t(repoErr)}</div>;
  } else if (scope === "turn" && !tv) {
    body = <div class="nx-state">{t("正在载入改动…")}</div>;
  } else if (scope === "turn" && tv?.mode === "exact") {
    const tr = tv.turn, dk = turnDiffKey(tr, turnsKey);
    body = <>
      {!tr.complete && <div class="nx-dim nx-turn-note" data-live="true">{t("进行中 · 截至现在")}</div>}
      {!tr.files.length ? (tr.complete ? <div class="nx-state">{t("这一轮没有改动")}</div> : <div class="nx-state">{t("这一轮到现在还没有改动")}</div>)
        : tr.files.map((f) => <TurnFileRow key={f.path} sessionId={sessionId} turn={tr} file={f} diffKey={dk} />)}
    </>;
  } else if (scope === "turn") {
    // 推测：会话里认出的编辑 × 任务 diff。写明不是这一轮的精确改动；拿不到的原因先写（规则 9）
    const why = tv?.mode === "guess" ? tv.reason : "";
    body = <>
      <div class="nx-dim nx-turn-note" data-guess="true">{why ? t("{0}——按对话里认出的编辑推测，不是这一轮的精确改动", t(why)) : t("按对话里认出的编辑推测，不是这一轮的精确改动")}</div>
      {!turnFiles.length ? <div class="nx-state">{t("这一轮没有记录改动")}</div>
        : turnFiles.map((p) => <FileRow key={p} path={p} file={taskDiff?.key === taskKey ? matchFile(taskDiff.files, p) || null : null} />)}
    </>;
  } else if (scope === "main" && !pr) {
    body = <div class="nx-state">{t("还没有 PR：对 main 的改动要先开 PR 才拿得到")}</div>;
  } else if (scope === "main" && !slug) {
    body = <div class="nx-state">{t("PR 地址不是 github.com，拿不到对 main 的 diff")}</div>;
  } else if (loading) {
    body = <div class="nx-state">{t("正在载入改动…")}</div>;
  } else if (cur?.err) {
    body = <div class="nx-state" data-state="error">{t(repoErrorText(cur.err))}</div>;
  } else if (!cur || cur.empty) {
    body = <div class="nx-state">{t(scope === "main" ? "PR 里没有改动" : "工作区没有改动")}</div>;
  } else {
    body = cur.files.map((f) => <FileRow key={f.path} path={f.path} file={f} />);
  }
  const stat = scope === "turn" && tv?.mode === "exact" ? { files: tv.turn.files.length, add: tv.turn.add, del: tv.turn.del }
    : cur && !cur.err && cur.files.length ? diffStatOf(cur.files) : null;
  return (
    <div class="nx-pane nx-changes">
      <div class="nx-changes-top">
        <div class="nx-segctl" role="group" aria-label={t("范围")}>
          {SCOPES.map((s) => <button key={s.key} type="button" data-on={scope === s.key ? "true" : undefined} data-scope={s.key} onClick={() => setScope(s.key)}>{t(s.label)}</button>)}
        </div>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" data-act="repo-open" title={t("在 daemon 那台机器上用 VSCode 打开任务目录（worktree 任务开的是 worktree）")} onClick={() => void openRepo(sessionId)}>{t("在编辑器打开")}</button>
      </div>
      {repo && (
        <div class="nx-repo-line mono">
          <span>{repo.branch}{repo.isWorktree ? " · worktree" : ""}</span>
          <span data-st={repo.gitOk === false ? "bad" : repo.dirty ? "ask" : undefined}>{repo.gitOk === false ? t("git 状态读不出") : repo.dirty ? t("{0} 个文件未提交", repo.dirty) : t("已全部提交")}</span>
          <span>{repo.upstream === false ? t("分支还没推送") : `↑${repo.ahead} ↓${repo.behind}`}</span>
          {pr && <span>{safeUrl(pr.url) ? <a href={safeUrl(pr.url)} target="_blank" rel="noopener">PR #{pr.number}</a> : `PR #${pr.number}`} {t(pr.isDraft ? "草稿" : pr.state === "MERGED" ? "已合并" : pr.state === "CLOSED" ? "已关闭" : "待合并")}</span>}
          {stat && stat.files > 0 && <span>{t("{0} 个文件", stat.files)} <DS add={stat.add} del={stat.del} /></span>}
        </div>
      )}
      <div class="nx-files">{body}</div>
      {scope !== "main" && repo && (
        <div class="nx-pane-acts">
          <button type="button" class="nx-btn sm" disabled={busy || !repo.dirty} onClick={() => void act("commit")}>{t("提交…")}</button>
          <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void act("push")}>{t("推送")}</button>
          {!pr && <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => void act("pr")}>{t("开 PR")}</button>}
        </div>
      )}
    </div>
  );
}

/* ---------------- 检查页 ---------------- */
const CHECK_MARK = { ok: "✓", bad: "✗", none: "—", na: "·" } as const;
function ChecksPane({ model, task, item, sessionId }: { model: ConvModel; task: WorkItemDetail | null; item: WorkItem; sessionId: string }) {
  useEffect(() => { void loadRepo(sessionId); }, [sessionId]);
  const repo = repoOf(sessionId)?.status || null, pl = task?.pipeline || null;
  const vs = allVerifications(model), prUrl = pl?.prUrl || item.pipeline?.prUrl;
  if (!checksApply({ pipeline: pl, verifications: vs, edited: editedFiles(model), diffstat: (item as WorkItemX).diffstat, repo, prUrl })) return <div class="nx-pane nx-checks"><div class="nx-dim">{t("不是编码任务，没有检查项")}</div></div>;
  const rows = checkRows({ pipeline: pl, verifications: vs, pr: repo?.pr, prUrl }, t);
  const sum = checksSummary(rows, pl);
  return (
    <div class="nx-pane nx-checks">
      <div class="nx-checks-top" data-ok={!sum.fromSession && sum.releasable ? "true" : undefined} data-src={sum.fromSession ? "session" : undefined}>
        {sum.noCode ? t("这件事判成不改代码，没有可发布判据；下面是从会话记录里找到的")
          : sum.fromSession ? t("这件事没走编码流水线，下面是从会话记录里找到的")
          : sum.releasable ? <>{CHECK_MARK.ok} {t(pl?.status === "done" && !pl.released ? "可发布，等你" : "可发布")}</> : t("还差：{0}", sum.missing.join("、"))}
      </div>
      <dl class="nx-checks-list">
        {rows.map((r) => (
          <Fragment key={r.key}>
            <dt data-st={r.state}><span class="nx-check-mark" aria-hidden="true">{CHECK_MARK[r.state]}</span>{t(r.label)}</dt>
            <dd data-st={r.state}>{r.url && safeUrl(r.url) ? <a href={safeUrl(r.url)} target="_blank" rel="noopener">{r.text}</a> : r.text}</dd>
          </Fragment>
        ))}
      </dl>
      <div class="nx-dim">{sum.fromSession
        ? t("没走流水线时只能参考会话记录：verify / 预发布来自会话里的验证记录，PR 来自 gh；没有读数就写「—」")
        : t("五项都读编码流水线的记录：verify / 预发布是 Ownward 在任务 worktree 里跑项目登记的命令看退出码，测试看自测段的退出码，评审看评审段的结论，PR CI 看 GitHub 上的检查。「·」是不适用（项目没登记命令、没配 CI、设置里跳过了），不计数；「—」是还没做到")}</div>
    </div>
  );
}

/* ---------------- 面板 ---------------- */
const TABS: { key: DrawerTab; label: string }[] = [{ key: "process", label: "过程" }, { key: "changes", label: "改动" }, { key: "task", label: "任务" }, { key: "checks", label: "检查" }];

export function Drawer({ item, model, dev, task, roleSkill, sessionId, tab, forceOverlay = false }: { forceOverlay?: boolean; item: WorkItem; model: ConvModel | null; dev: DevMessages | null; task: WorkItemDetail | null; roleSkill?: WorkItemDetailResponse["roleSkill"]; sessionId: string; tab?: DrawerTab }) {
  const r = route.value, cur: DrawerTab = tab || panelTab.value || "process";
  const errs = model ? latestErrors(model) : 0;
  useEffect(() => { if (sessionId) void loadRepo(sessionId); }, [sessionId]);
  const repo = repoOf(sessionId)?.status || null;
  // 改动页的范围放在面板这一层：切到别的页签再回来不丢；「本轮」且对上了精确的那一轮时，页签尾随显示这一轮的 diffstat
  const [scope, setScope] = useState<Scope>("task");
  const tv = scope === "turn" && model ? turnViewFor(model.msgs, model.segs, pickSegment(model, r.turn), sessionId) : null;
  const stat = tv?.mode === "exact" ? { add: tv.turn.add, del: tv.turn.del } : repo ? parseStatLine(repo.diffStat) : null;
  const pl = task?.pipeline || null;
  const vs = model ? allVerifications(model) : [];
  const sum = model && checksApply({ pipeline: pl, verifications: vs, edited: editedFiles(model), diffstat: (item as WorkItemX).diffstat, repo, prUrl: pl?.prUrl || item.pipeline?.prUrl })
    ? checksSummary(checkRows({ pipeline: pl, verifications: vs, pr: repo?.pr, prUrl: pl?.prUrl }, t), pl) : null;
  const foot = dev ? [sessionId ? t("任务号 {0}", sessionId) : "", dev.cwd || "", dev.approvalMode ? t("审批 {0}", t(modeLabel(dev.approvalMode))) : ""].filter(Boolean).join(" · ") : "";
  return (
    <aside class="nx-drawer nx-panel" data-overlay={forceOverlay || !wide.value ? "true" : undefined} aria-label={t("面板")}>
      <div class="nx-panel-tabs" role="tablist">
        {TABS.map((x, i) => (
          <button key={x.key} type="button" role="tab" class="nx-ptab" data-tab={x.key} aria-selected={cur === x.key} title={`⌘⇧${i + 1}`} onClick={() => openDrawer(x.key)}>
            {t(x.label)}
            {x.key === "process" && errs > 0 && <span class="nx-ptab-trail nx-err-badge">⚠ {errs}</span>}
            {x.key === "changes" && stat && (stat.add || stat.del) ? <span class="nx-ptab-trail"><DS add={stat.add} del={stat.del} /></span> : null}
            {x.key === "checks" && sum && <span class="nx-ptab-trail mono" data-ok={sum.releasable ? "true" : undefined}>{sum.ok}/{sum.total}</span>}
          </button>
        ))}
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost nx-panel-close" title={t("关闭（⌘J）")} aria-label={t("关闭面板")} onClick={closeDrawer}>✕</button>
      </div>
      <div class="nx-panel-body">
        {!dev || !model ? <div class="nx-state">{t("正在载入…")}</div>
          : cur === "process" ? <ProcessView model={model} dev={dev} k={pickSegment(model, r.turn)} onPick={(turn) => navigate({ turn })} compact foot={foot} />
          : cur === "changes" ? <ChangesPane model={model} sessionId={sessionId} turnKey={r.turn} scope={scope} setScope={setScope} />
          : cur === "task" ? <TaskPane item={item} dev={dev} task={task} roleSkill={roleSkill} sessionId={sessionId} />
          : <ChecksPane model={model} task={task} item={item} sessionId={sessionId} />}
      </div>
    </aside>
  );
}
/** 新名字（DESIGN.md 叫面板）；类名与地址字段沿用 drawer */
export const Panel = Drawer;
