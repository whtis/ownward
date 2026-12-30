// 面板（⌘J；DESIGN.md §6 / §7）：过程 / 改动 / 任务三页。≥1024px 常驻右侧 384（320 – 45vw，先于主区让步），窄屏是浮层（Esc 关）。
// 开着哪页、看哪一轮都在地址里（drawer= / turn=；人关了写 drawer=off）；⌘⇧1/2/3 切页绑在 Item 上。
// 页签尾随：过程 ⚠n（最近一轮出错数，规则 12：常驻、标红）、改动 diffstat（/api/dev/repo 的 diff --stat）。
// 改动页：范围分段 本轮（GET /api/dev/repo/turns 按时间窗对上的那一轮的精确改动，turns.ts；对不上 / 拿不到时退回「会话里认出的编辑 × 任务 diff」并写明是推测）/ 本任务（GET /api/dev/repo/diff）/ 对 main（GET /api/gh/pr/diff，要先有 PR）；
//   按文件 diffstat，点开可引用单行，也可跨文件暂存批注、合并退改和复验（ReviewPanel.tsx）。
// 任务页：读数（状态 / 任务号 / 角色 / 项目 / 引擎 · 模型 · 深度 / 分支 / 目录 / 开始 / 原话 / ctx / 额度 / 审批档位）+ 操作（中断 / 输入权 / 分叉 / 接力 / 分享）。
//   审批档位与记住的规则搬去了 设置 · 审批（旧「审批」页由请求坞取代）。
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, type ApiError } from "../api.ts";
import { diffStatOf, parseStatLine, parseUnifiedDiff, repoSlugOf, type DiffFile } from "../conversation/diff.ts";
import { safeUrl } from "../conversation/md.ts";
import { isRemoteSession, modKey } from "../desktop-bridge.ts";
import { segmentEdits } from "../conversation/split.ts";
import { pickSegment, type ConvModel } from "../conversation/view-model.ts";
import { t } from "../i18n.ts";
import { toastImportError } from "../lazy.tsx";
import { navigate, route, type DrawerTab } from "../router.ts";
import { closeDrawer, openDrawer, panelTab, wide } from "../state/drawer.ts";
import { formatTime } from "../time.ts";
import type { DevMessages, WorkItem, WorkItemDetail } from "../types.ts";
import { modeLabel } from "./decision-model.ts";
import { control, interrupt, repoAct } from "./actions.ts";
import { headlineOf } from "./card-model.ts";
import { DiffBlock, ReviewPanel, useReviewFile } from "./ReviewPanel.tsx";
import { CtxPill, UsagePill } from "./meters.tsx";
import { ProcessView } from "./ProcessView.tsx";
import { loadRepo, repoErrorText, repoOf } from "./repo-state.ts";
import { threadTierLabel, tierLabel } from "../new/codex-tier.ts";
import { caps, type CodexTier } from "../new/catalog.ts";
import { forkReason, forkSession, openForkSettings, LazyHandoff } from "../new/relay-entry.tsx";
import { trustedHostOrigin } from "../new/trusted-host.ts";
import { ApprovalModeSwitch, SandboxSwitch, TaskExtras } from "./gaps.tsx";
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
    m.openShare({ project: item.who?.project || task?.project || "",
      provider: [dev.backend || dev.providerId, dev.model].filter(Boolean).join(" · "), messages: dev.messages || [], omitted: dev.omitted || 0, range });
  } catch (e) { toastImportError("分享没载进来：{0}", e); }
}

const DS = ({ add, del }: { add: number; del: number }) => <span class="nx-ds"><span class="p">+{add}</span> <span class="m">−{del}</span></span>;

/* ---------------- 任务页 ---------------- */
function TaskPane({ item, dev, task, sessionId }: { item: WorkItem; dev: DevMessages; task: WorkItemDetail | null; sessionId: string }) {
  const running = dev.turn === "running", waiting = (dev.pending || []).length > 0;
  const st = running ? (waiting ? "等你处理" : "正在工作") : task?.status === "running" ? "空闲" : task?.status === "exited" ? (task.exitCode === 0 ? "完成" : "已结束") : "空闲";
  const started = task?.startedAt || item.startedAt;
  const head = headlineOf(item);
  const codex = (dev.backend || dev.providerId) === "codex";
  const tier = codex ? dev.codexServiceTier : undefined;
  const canInherit = !!tier && (tier === "default" || caps.value.codexFast?.[dev.model || caps.value.caps.codex?.cliDefault?.model || ""] === true);
  const [inherit, setInherit] = useState<{ id: string; tier: CodexTier } | null>(null);
  const useParent = canInherit && inherit?.id === sessionId && inherit.tier === tier;
  const rows: [string, string, string?][] = [
    ["状态", t(st), waiting ? "ask" : running ? "run" : ""],
    ["任务", sessionId],
    ["角色", item.who?.roleName || task?.roleName || ""],
    ["项目", item.who?.project || task?.project || ""],
    ["引擎", [dev.backend || dev.providerId, dev.model, dev.effort].filter(Boolean).join(" · ")],
    ["会话档位", codex ? threadTierLabel(caps.value, dev.model, tier) : ""],
    ["分支", task?.branch || ""],
    ["目录", dev.cwd || ""],
    ["开始", started ? formatTime(started, "short") : ""],
    ["原话", head.sub],
  ];
  const ctl = dev.control ?? "ownward";
  const [relay, setRelay] = useState<"" | "confirm" | "fork" | "handoff">("");
  const [showForkGuide, setShowForkGuide] = useState(false);
  const [ForkInfoView, setForkInfoView] = useState<typeof import("../new/HostInfoPage.tsx").HostInfoPage | null>(null);
  const forkConfirmRef = useRef<HTMLDivElement>(null);
  const rawProvider = dev.backend || dev.providerId || "";
  const forkGuideProvider = rawProvider === "codex" || rawProvider === "claude" || rawProvider === "pi" ? rawProvider : undefined;
  const canForkGuide = dev.forkGuidePage === "v1" && trustedHostOrigin();
  const blocked = forkReason(dev);

  useEffect(() => {
    setShowForkGuide(false);
  }, [sessionId]);

  useEffect(() => {
    let alive = true;
    if (showForkGuide && !ForkInfoView) {
      void import("../new/HostInfoPage.tsx").then((m) => { if (alive) setForkInfoView(() => m.HostInfoPage); });
    }
    return () => { alive = false; };
  }, [showForkGuide, ForkInfoView]);

  useEffect(() => {
    if (!showForkGuide) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setShowForkGuide(false);
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [showForkGuide]);

  return (
    <div class="nx-pane">
      <dl class="nx-kvlist">
        {rows.filter(([, v]) => v).map(([k, v, tone]) => <Fragment key={k}><dt>{t(k)}</dt><dd data-st={tone || undefined} class={k === "任务" || k === "分支" || k === "目录" ? "mono" : undefined}>{v}</dd></Fragment>)}
        <dt>{t("上下文")}</dt><dd><CtxPill dev={dev} /></dd>
        {!dev.quotaUnavailable && !dev.stale && <><dt>{t("额度")}</dt><dd><UsagePill provider={dev.providerId || dev.backend || ""} /></dd></>}
      </dl>
      {codex ? <SandboxSwitch dev={dev} sessionId={sessionId} /> : <ApprovalModeSwitch dev={dev} sessionId={sessionId} />}
      <div class="nx-pane-sec">{t("操作")}</div>
      <div class="nx-pane-acts">
        {running && <button type="button" class="nx-btn sm danger" onClick={() => void interrupt(sessionId)}>{t("中断本轮")}</button>}
        {ctl === "ownward" && <button type="button" class="nx-btn sm ghost" onClick={() => void control(sessionId, "release")}>{t("释放输入权")}</button>}
        {ctl !== "ownward" && <button type="button" class="nx-btn sm" onClick={() => void control(sessionId, "take")}>{t("接管输入")}</button>}
        <button type="button" class="nx-btn sm ghost" data-act="fork" disabled={!!blocked || relay === "fork"} aria-expanded={relay === "confirm"} title={blocked || t("带着完整上下文新开一个会话，原会话不受影响")} onClick={() => { setInherit(null); setShowForkGuide(false); setRelay(relay === "confirm" ? "" : "confirm"); }}>{t(relay === "fork" ? "分叉中…" : "分叉")}</button>
        <span class="nx-pop-anchor"><button type="button" class="nx-btn sm ghost" disabled={relay === "fork"} aria-expanded={relay === "handoff"} title={t("换一家引擎接着做：原会话保留")} onClick={() => { setShowForkGuide(false); setRelay(relay === "handoff" ? "" : "handoff"); }}>{t("接力到另一引擎…")}</button>
          {relay === "handoff" && <LazyHandoff sessionId={sessionId} dev={dev} onClose={() => setRelay("")} />}</span>
        <button type="button" class="nx-btn sm ghost" title={t("点选几条消息（或先在对话里划选一段），生成一张分享图片")}
          onMouseDown={() => { shareRange = currentRange(); }} onClick={() => void openShareFor(item, dev, task)}>{t("分享")}</button>
      </div>
      {blocked ? <div class="nx-dim">{blocked}
        {codex && dev.forkUnavailableReason === "disabled" && dev.operability !== "read-only" &&
          <button type="button" class="nx-btn sm ghost" data-act="open-fork-settings" onClick={() => openForkSettings(sessionId, { availableTier: canInherit ? tier : undefined })}>{t("去开启")}</button>}
      </div> : relay === "confirm" && (
        <div ref={forkConfirmRef} class="nx-fork-confirm" role="group" aria-label={t("确认分叉")}>
          {t("新会话会沿用上下文，等你发消息后才开始。两个会话共用工作目录，修改同一文件时可能冲突。")}
          {canInherit && <label class="nx-fork-tier">
            <input type="checkbox" checked={useParent}
              onChange={(e) => setInherit(e.currentTarget.checked && tier ? { id: sessionId, tier } : null)} />
            {t("本次分叉沿用 {0} 档位", tierLabel(tier))}
            <span class="nx-dim">{useParent && tier === "priority" ? t("Fast 可能增加用量") : t("未勾选时跟随分支首轮的默认设置")}</span>
          </label>}
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm" data-act="confirm-fork" onClick={async () => {
              setRelay("fork");
              try { await forkSession(sessionId, useParent ? tier : undefined); } finally { setInherit(null); setShowForkGuide(false); setRelay(""); }
            }}>{t("确认分叉")}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => { setShowForkGuide(false); setRelay(""); }}>{t("取消")}</button>
            {canForkGuide && !showForkGuide && (
              <button type="button" class="nx-btn sm ghost" data-act="fork-guide" onClick={() => setShowForkGuide(true)}>{t("分叉说明")}</button>
            )}
          </div>
          {canForkGuide && showForkGuide && (
            ForkInfoView
              ? <ForkInfoView
                kind="fork-guide"
                provider={forkGuideProvider}
                tier={tier === "priority" || tier === "default" ? tier : undefined}
                title={t("分叉说明")}
                backLabel={t("返回分叉确认")}
                onClose={() => setShowForkGuide(false)}
                onLayout={() => forkConfirmRef.current?.scrollIntoView({ block: "end" })}
              />
              : <>
                <button type="button" class="nx-btn" data-act="fork-guide-back" style={{ minHeight: 44 }} onClick={() => setShowForkGuide(false)}>{t("返回分叉确认")}</button>
                <p role="status">{t("正在读取详情页…")}</p>
              </>
          )}
        </div>
      )}
      <TaskExtras dev={dev} sessionId={sessionId} />
    </div>
  );
}

/* ---------------- 改动页 ---------------- */
type Scope = "turn" | "task" | "main";
type DiffLoad = { key: string; files: DiffFile[]; err: string; empty: boolean };
const SCOPES: { key: Scope; label: string }[] = [{ key: "turn", label: "本轮" }, { key: "task", label: "本任务" }, { key: "main", label: "对 main" }];
function matchFile(files: DiffFile[], path: string) {
  const exact = files.find((f) => f.path === path);
  if (exact) return exact;
  const matches = files.filter((f) => path.endsWith(`/${f.path}`) || f.path.endsWith(`/${path}`));
  return matches.length === 1 ? matches[0] : null;
}

function FileRow({ file, path }: { file: DiffFile | null; path: string }) {
  const [open, setOpen] = useState(false);
  const focus = useReviewFile(file, setOpen);
  const can = !!file && file.hunks.length > 0;
  return (
    <div class="nx-file-wrap" ref={focus}>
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

function ChangesPane({ model, sessionId, dev, itemId, turnKey, scope, setScope }: { model: ConvModel; dev: DevMessages; itemId: string; sessionId: string; turnKey: number | null; scope: Scope; setScope: (s: Scope) => void }) {
  const [taskDiff, setTaskDiff] = useState<DiffLoad | null>(null), [prDiff, setPrDiff] = useState<DiffLoad | null>(null), [busy, setBusy] = useState(false);
  const entry = repoOf(sessionId), repo = entry?.status || null, pr = repo?.pr || null;
  useEffect(() => { void loadRepo(sessionId); }, [sessionId]);
  // 任务 diff：本轮 / 本任务都要（本轮的 diff 块从里面挑文件）；仓库一变（dirty / diffStat）就重拉
  const taskKey = `${sessionId}|${dev.turnEnds?.at(-1)?.commandId || ""}|${repo?.dirty ?? ""}|${repo?.diffStat ?? ""}`;
  // 预览、发送和复验均强制取最新补丁。内容可能改了，统计数字却没变。
  const serial = useRef(0);
  const refresh = async () => {
    const n = ++serial.current;
    try {
      const r = await getJSON<{ ok: boolean; text?: string; msg?: string }>(`/api/dev/repo/diff?id=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
      if (!r.ok || typeof r.text !== "string") throw new Error(r.msg || t("diff 获取失败"));
      const files = parseUnifiedDiff(r.text);
      if (n !== serial.current) throw new Error(t("请求已取消"));
      setTaskDiff({ key: taskKey, files, err: "", empty: !files.length });
      return files;
    } catch (e) {
      if (n === serial.current) setTaskDiff({ key: taskKey, files: [], err: (e as Error).message, empty: false });
      throw e;
    }
  };
  useEffect(() => {
    void refresh().catch(() => {}); // 失败已在改动页标明
    return () => { serial.current++; };
  }, [taskKey]);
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
        {!isRemoteSession() && <button type="button" class="nx-btn sm ghost" data-act="repo-open" title={t("在 daemon 那台机器上用 VSCode 打开任务目录（worktree 任务开的是 worktree）")} onClick={() => void openRepo(sessionId)}>{t("在编辑器打开")}</button>}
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
      <ReviewPanel sessionId={sessionId} itemId={itemId} dev={dev} files={taskDiff?.key === taskKey && !taskDiff.err ? taskDiff.files : null}
        refresh={refresh} showTask={() => setScope("task")}>
        <div class="nx-files">{body}</div>
      </ReviewPanel>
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

/* ---------------- 面板 ---------------- */
const TABS: { key: DrawerTab; label: string }[] = [{ key: "process", label: "过程" }, { key: "changes", label: "改动" }, { key: "task", label: "任务" }];

export function Drawer({ item, model, dev, task, sessionId, tab, forceOverlay = false, overlay }: { forceOverlay?: boolean; overlay?: boolean; item: WorkItem; model: ConvModel | null; dev: DevMessages | null; task: WorkItemDetail | null; sessionId: string; tab?: DrawerTab }) {
  const r = route.value, cur: DrawerTab = tab || panelTab.value || "process";
  const selectedK = model ? pickSegment(model, r.turn) : -1;
  const errs = model && selectedK >= 0 ? model.segs[selectedK]!.errors : 0;
  useEffect(() => { if (sessionId) void loadRepo(sessionId); }, [sessionId]);
  const repo = repoOf(sessionId)?.status || null;
  // 改动页的范围放在面板这一层：切到别的页签再回来不丢；「本轮」且对上了精确的那一轮时，页签尾随显示这一轮的 diffstat
  const [scope, setScope] = useState<Scope>("task");
  const tv = scope === "turn" && model ? turnViewFor(model.msgs, model.segs, selectedK, sessionId) : null;
  const stat = tv?.mode === "exact" ? { add: tv.turn.add, del: tv.turn.del } : repo ? parseStatLine(repo.diffStat) : null;
  const foot = dev ? [sessionId ? t("任务号 {0}", sessionId) : "", dev.cwd || "", dev.approvalMode ? t("审批 {0}", t(modeLabel(dev.approvalMode))) : ""].filter(Boolean).join(" · ") : "";
  const isOverlay = overlay !== undefined ? overlay : (forceOverlay || !wide.value);
  return (
    <aside class="nx-drawer nx-panel" data-overlay={isOverlay ? "true" : undefined} aria-label={t("面板")}>
      <div class="nx-panel-tabs" role="tablist">
        {TABS.map((x, i) => (
          <button key={x.key} type="button" role="tab" class="nx-ptab" data-tab={x.key} aria-selected={cur === x.key} title={modKey(i + 1, true)} onClick={() => openDrawer(x.key)}>
            {t(x.label)}
            {x.key === "process" && errs > 0 && <span class="nx-ptab-trail nx-err-badge">⚠ {errs}</span>}
            {x.key === "changes" && stat && (stat.add || stat.del) ? <span class="nx-ptab-trail"><DS add={stat.add} del={stat.del} /></span> : null}
          </button>
        ))}
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost nx-panel-close" title={t("关闭（{0}）", modKey("J"))} aria-label={t("关闭面板")} onClick={closeDrawer}>✕</button>
      </div>
      <div class="nx-panel-body">
        {!dev || !model ? <div class="nx-state">{t("正在载入…")}</div>
          : cur === "process" ? <ProcessView model={model} dev={dev} k={selectedK} onPick={(turn) => navigate({ turn })} compact foot={foot} />
          : cur === "changes" ? <ChangesPane key={JSON.stringify([sessionId, item.id])} dev={dev} itemId={item.id} model={model} sessionId={sessionId} turnKey={r.turn} scope={scope} setScope={setScope} />
          : <TaskPane key={sessionId} item={item} dev={dev} task={task} sessionId={sessionId} />}
      </div>
    </aside>
  );
}
