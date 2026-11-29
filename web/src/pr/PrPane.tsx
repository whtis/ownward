// PR 页（地址 item=pr:<repo>#<num>，W4）：旧 PR tab（旧 web/pr.js）的详情 + 审查操作并进「一件事」的中间栏。
// 读：GET /api/gh/pr（详情：标题 / 作者 / 分支 / 检查 / 评审结论 / 可合并性 / 文件 / 评论）+ GET /api/gh/prs（这张 PR 在哪个桶、忽略没有）；
// diff 点了才拉（GET /api/gh/pr/diff，服务端 200KB 封顶），按文件折叠，大文件 / 大 diff 默认收起、展开才渲染。
// 写：POST /api/gh/pr/act（approve / request-changes / comment / merge）、POST /api/gh/pr/ignore。
// approve / merge / 忽略都先在页内出确认（不用 confirm()）；失败把服务端原话摆在页上（规则 9），成功以回包的 msg 为准。
import { useEffect, useMemo, useState } from "preact/hooks";
import { BackButton } from "../work/BackButton.tsx";
import { getJSON, postResult, type ApiError } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { formatTime } from "../time.ts";
import { Md, StatusLine } from "../work/bits.tsx";
import { ACTION_DONE, bucketLabel, checkTone, defaultOpen, headline, lineKind, mergeableLabel, needsBody, parsePrId, reviewLabel, splitDiff, type DiffFile, type PrAction, type PrDetailView, type PrListItem, type Tone } from "./model.ts";

type Confirm = "" | "approve" | "merge" | "ignore" | "unignore";
const CONFIRM_TEXT: Record<Exclude<Confirm, "">, string> = {
  approve: "以你的 GitHub 身份 Approve 这个 PR？",
  merge: "squash 合并到目标分支并删除源分支？合并后撤不回来。",
  ignore: "忽略后这张 PR 不再提醒、也不在工作列表里出现（可以在这里恢复）。",
  unignore: "恢复关注这张 PR？",
};
const CONFIRM_GO: Record<Exclude<Confirm, "">, string> = { approve: "确认 Approve", merge: "确认合并", ignore: "确认忽略", unignore: "确认恢复" };

function Tag({ tone, text, title }: { tone?: Tone; text: string; title?: string }) {
  return <span class="nx-pr-tag" data-tone={tone || undefined} title={title}>{text}</span>;
}

function DiffBlock({ f, open, onToggle }: { f: DiffFile; open: boolean; onToggle: () => void }) {
  return (
    <div class="nx-pr-file" data-open={open ? "true" : undefined}>
      <button type="button" class="nx-pr-file-h" aria-expanded={open} onClick={onToggle}>
        <span class="nx-chev" aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span class="mono nx-pr-path" title={f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path}>{f.path}</span>
        {f.binary ? <span class="nx-dim">{t("二进制")}</span> : <span class="mono"><span class="nx-pr-add">+{f.add}</span> <span class="nx-pr-del">-{f.del}</span></span>}
        <span class="nx-dim mono">{t("{0} 行", f.lines.length)}</span>
      </button>
      {/* 收起时不渲染：几千行的文件挂在 DOM 上会拖慢整页 */}
      {open && <pre class="nx-pr-diff">{f.lines.map((l, i) => <span key={i} class="nx-pr-l" data-k={lineKind(l)}>{l || " "}{"\n"}</span>)}</pre>}
    </div>
  );
}

function DiffView({ repo, num }: { repo: string; num: number }) {
  const [state, setState] = useState<{ loading: boolean; err: string; text: string | null }>({ loading: false, err: "", text: null });
  const [open, setOpen] = useState<boolean[]>([]);
  const split = useMemo(() => (state.text === null ? null : splitDiff(state.text)), [state.text]);
  const load = async () => {
    setState({ loading: true, err: "", text: null });
    try {
      const r = await getJSON<{ ok?: boolean; text?: string; msg?: string }>(`/api/gh/pr/diff?repo=${encodeURIComponent(repo)}&num=${num}`);
      if (r?.ok && typeof r.text === "string") { setState({ loading: false, err: "", text: r.text }); setOpen(defaultOpen(splitDiff(r.text).files)); }
      else setState({ loading: false, err: r?.msg || t("diff 获取失败"), text: null });
    } catch (e) { setState({ loading: false, err: (e as ApiError).message || t("diff 获取失败"), text: null }); }
  };
  if (state.text === null) {
    return (
      <div class="nx-pr-diffbar">
        <button type="button" class="nx-btn sm" disabled={state.loading} onClick={() => void load()}>{t(state.loading ? "正在拉 diff…" : "看 Diff")}</button>
        {state.err && <span class="nx-pr-err" role="alert">{t("diff 没拉到：{0}", state.err)}</span>}
      </div>
    );
  }
  const files = split!.files;
  return (
    <div class="nx-pr-diffs">
      <div class="nx-pr-diffbar">
        <span class="nx-dim">{t("{0} 个文件", files.length)}</span>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" onClick={() => setOpen(files.map(() => true))}>{t("全部展开")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={() => setOpen(files.map(() => false))}>{t("全部收起")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={() => void load()}>{t("重新拉取")}</button>
      </div>
      {!files.length && <div class="nx-dim">{split!.preamble.length ? split!.preamble.join("\n") : t("（空 diff）")}</div>}
      {files.map((f, i) => <DiffBlock key={`${i}:${f.path}`} f={f} open={!!open[i]} onToggle={() => setOpen(open.map((x, j) => (j === i ? !x : x)))} />)}
      {split!.truncated && <div class="nx-alert" data-kind="warning">{t("diff 过大，服务端只给了前 200KB；完整版去 GitHub 看")}</div>}
    </div>
  );
}

export function PrPane({ itemId }: { itemId: string }) {
  const id = parsePrId(itemId);
  const [d, setD] = useState<PrDetailView | null>(null), [err, setErr] = useState(""), [li, setLi] = useState<PrListItem | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(""), [busy, setBusy] = useState(false), [res, setRes] = useState<{ ok: boolean; text: string } | null>(null);
  const [bodyFor, setBodyFor] = useState<"" | "request-changes" | "comment">(""), [body, setBody] = useState("");
  const [gone, setGone] = useState<"" | "merged" | "ignored">("");

  const load = async () => {
    if (!id) return;
    setErr("");
    try {
      const r = await getJSON<PrDetailView & { ok?: boolean; msg?: string }>(`/api/gh/pr?repo=${encodeURIComponent(id.repo)}&num=${id.num}`);
      if (!r || r.ok === false || typeof r.title !== "string") { setErr(r?.msg || t("详情获取失败")); return; }
      setD(r);
    } catch (e) {
      const m = (e as ApiError).message || "";
      setErr(/gh|not logged/i.test(m) && !/PR 不存在/.test(m) ? t("详情没拉到：{0}（需要 gh CLI 已登录：gh auth login）", m) : t("详情没拉到：{0}", m));
    }
    // 桶 / 忽略状态只在列表里有：拉不到不影响详情，只是少一枚标签
    getJSON<PrListItem[]>("/api/gh/prs").then((l) => { if (Array.isArray(l)) setLi(l.find((x) => x.repo === id.repo && x.number === id.num) || null); }, () => { /* 列表拿不到不挡详情 */ });
  };
  useEffect(() => { setD(null); setLi(null); setConfirm(""); setRes(null); setGone(""); setBodyFor(""); setBody(""); void load(); }, [itemId]);

  if (!id) return <section class="nx-item nx-empty"><div class="nx-empty-inner"><div class="nx-state" data-state="error">{t("PR 地址不对：{0}", itemId)}</div><button type="button" class="nx-btn sm" onClick={() => navigate({ item: null })}>{t("回收件箱")}</button></div></section>;

  const act = async (action: PrAction, text?: string) => {
    setBusy(true); setConfirm(""); setRes(null);
    const r = await postResult<{ msg?: string }>("/api/gh/pr/act", { repo: id.repo, num: id.num, action, body: text || undefined });
    setBusy(false);
    const msg = r.ok ? r.msg || t(ACTION_DONE[action]) : t("没办成：{0}", r.msg);
    setRes({ ok: r.ok, text: msg }); toast(msg, r.ok ? "info" : "bad");
    if (!r.ok) return;
    setBodyFor(""); setBody("");
    if (action === "merge") { setGone("merged"); void refreshWork(); return; }
    void refreshWork(); void load();
  };
  const ignore = async (on: boolean) => {
    setBusy(true); setConfirm(""); setRes(null);
    const r = await postResult<{ msg?: string }>("/api/gh/pr/ignore", { repo: id.repo, num: id.num, ignore: on });
    setBusy(false);
    const msg = r.ok ? r.msg || t(on ? "已忽略" : "已恢复关注") : t("没办成：{0}", r.msg);
    setRes({ ok: r.ok, text: msg }); toast(msg, r.ok ? "info" : "bad");
    if (!r.ok) return;
    setLi(li ? { ...li, ignored: on } : li);
    if (on) setGone("ignored");
    void refreshWork();
  };
  const onConfirm = () => {
    if (confirm === "approve" || confirm === "merge") void act(confirm);
    else if (confirm === "ignore" || confirm === "unignore") void ignore(confirm === "ignore");
  };

  const url = safeUrl(d?.url || "");
  const head = d ? headline(d, li) : null;
  const mt = d ? mergeableLabel(d.mergeable) : null, rv = d ? reviewLabel(d.reviewDecision) : null, bk = li ? bucketLabel(li) : null;
  return (
    <section class="nx-item nx-pr" aria-labelledby="nx-item-title">
      <header class="nx-item-head">
        <BackButton />
        <span class="nx-av pr" style="width:36px;height:36px;font-size:13px" aria-hidden="true">PR</span>
        <div class="nx-item-titles">
          <h1 id="nx-item-title" class="nx-item-title" title={d?.title}>{d?.title || `${id.repo}#${id.num}`}</h1>
          <div class="nx-item-sub">
            <span class="mono">{id.repo}#{id.num}</span>
            {d?.author && <span>{d.author}</span>}
            {d && <span class="mono">{d.branch} → {d.baseBranch}</span>}
            {li?.updatedAt && <span>{t("更新于 {0}", formatTime(li.updatedAt, "short"))}</span>}
          </div>
        </div>
      </header>
      {gone ? (
        <div class="nx-scroll"><div class="nx-empty-inner nx-pr-gone">
          <div class="nx-empty-k">{t(gone === "merged" ? "PR 已合并" : "PR 已忽略")}</div>
          {res && <div class="nx-dim">{res.text}</div>}
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm" onClick={() => navigate({ item: null })}>{t("回收件箱")}</button>
            {gone === "ignored" && <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => { setGone(""); void ignore(false); }}>{t("撤销忽略")}</button>}
            {url && <a class="nx-btn sm ghost" href={url} target="_blank" rel="noopener">{t("在 GitHub 打开")}</a>}
          </div>
        </div></div>
      ) : (
        <>
          {head && <StatusLine tone={head.tone} text={t(head.text)}>
            <span class="nx-status-acts">{url && <a class="nx-btn sm" href={url} target="_blank" rel="noopener">{t("在 GitHub 打开")}</a>}</span>
          </StatusLine>}
          <div class="nx-scroll"><div class="nx-pr-body">
            {err && <div class="nx-alert" data-kind="error" role="alert">{err}<button type="button" class="nx-btn sm" onClick={() => void load()}>{t("重试")}</button></div>}
            {!d && !err && <ListSkeleton rows={6} label={t("正在载入详情…")} />}
            {d && <>
              <div class="nx-pr-tags">
                {bk?.text && <Tag tone={bk.tone} text={t(bk.text)} />}
                {li?.ignored && <Tag text={t("已忽略")} />}
                {mt && mt.text !== bk?.text && <Tag tone={mt.tone} text={t(mt.text)} />}
                {rv && <Tag tone={rv.tone} text={t(rv.text)} />}
                <span class="mono nx-pr-stat"><span class="nx-pr-add">+{d.additions}</span> <span class="nx-pr-del">−{d.deletions}</span></span>
              </div>
              {d.checks.length > 0 && (
                <div class="nx-pr-sec"><div class="nx-pane-sec">{t("检查（{0}）", d.checks.length)}</div>
                  <div class="nx-pr-tags">{d.checks.map((c, i) => <Tag key={`${i}:${c.name}`} tone={checkTone(c.state)} title={c.name} text={`${c.name.slice(0, 32)} · ${c.state.toLowerCase()}`} />)}</div></div>
              )}
              {d.body && <div class="nx-pr-desc"><Md text={d.body} class="nx-doc" /></div>}

              <div class="nx-pr-sec"><div class="nx-pane-sec">{t("操作")}</div>
                <div class="nx-pane-acts">
                  <button type="button" class="nx-btn sm" disabled={busy} onClick={() => setConfirm("approve")}>Approve</button>
                  <button type="button" class="nx-btn sm ghost" disabled={busy} aria-expanded={bodyFor === "request-changes"} onClick={() => setBodyFor(bodyFor === "request-changes" ? "" : "request-changes")}>Request changes</button>
                  <button type="button" class="nx-btn sm ghost" disabled={busy} aria-expanded={bodyFor === "comment"} onClick={() => setBodyFor(bodyFor === "comment" ? "" : "comment")}>Comment</button>
                  <button type="button" class="nx-btn sm danger" data-act="merge" disabled={busy} onClick={() => setConfirm("merge")}>Merge (squash)</button>
                  <span class="nx-spacer" />
                  <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setConfirm(li?.ignored ? "unignore" : "ignore")}>{t(li?.ignored ? "恢复关注" : "忽略此 PR")}</button>
                </div>
                {confirm && (
                  <div class="nx-confirm" role="alertdialog" aria-label={t(CONFIRM_GO[confirm])} data-kind={confirm}>
                    <div>{t(CONFIRM_TEXT[confirm])}</div>
                    {confirm === "merge" && d.mergeable === "CONFLICTING" && <div class="nx-pr-err">{t("GitHub 报告这个 PR 有冲突，合并多半会被拒")}</div>}
                    <div class="nx-pane-acts">
                      <button type="button" class={`nx-btn sm ${confirm === "merge" || confirm === "ignore" ? "danger" : "primary"}`} data-go={confirm} disabled={busy} onClick={onConfirm}>{t(CONFIRM_GO[confirm])}</button>
                      <button type="button" class="nx-btn sm ghost" onClick={() => setConfirm("")}>{t("取消")}</button>
                    </div>
                  </div>
                )}
                {bodyFor && (
                  <form class="nx-pr-review" onSubmit={(e) => { e.preventDefault(); if (needsBody(bodyFor) && !body.trim()) { toast(t("request-changes / comment 需要填写内容"), "bad"); return; } void act(bodyFor, body); }}>
                    <textarea class="nx-textarea" rows={3} value={body} placeholder={t(bodyFor === "comment" ? "评论内容…" : "要求修改什么…")} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
                    <div class="nx-pane-acts">
                      <button type="submit" class="nx-btn sm primary" disabled={busy || !body.trim()}>{bodyFor === "comment" ? "Comment" : "Request changes"}</button>
                      <button type="button" class="nx-btn sm ghost" onClick={() => { setBodyFor(""); setBody(""); }}>{t("取消")}</button>
                    </div>
                  </form>
                )}
                {res && <div class={res.ok ? "nx-dim" : "nx-pr-err"} role="status">{res.text}</div>}
              </div>

              <div class="nx-pr-sec"><div class="nx-pane-sec">{t("改动（{0} 个文件）", d.files.length)}</div>
                {d.files.length > 0 && (
                  <details class="nx-pr-files"><summary>{t("文件清单")}</summary>
                    {d.files.map((f) => <div key={f.path} class="nx-pr-frow mono"><span class="nx-pr-add">+{f.additions}</span><span class="nx-pr-del">-{f.deletions}</span><span class="nx-pr-path" title={f.path}>{f.path}</span></div>)}
                  </details>
                )}
                <DiffView repo={id.repo} num={id.num} />
              </div>

              <div class="nx-pr-sec"><div class="nx-pane-sec">{t("评论（{0}）", d.comments.length)}</div>
                {!d.comments.length ? <div class="nx-dim">{t("还没有评论")}</div> : d.comments.map((c, i) => (
                  <div key={i} class="nx-pr-comment">
                    <div class="nx-dim"><b>{c.author || t("（未知）")}</b> · {formatTime(c.at, "short")}</div>
                    <Md text={c.body} class="nx-doc" />
                  </div>
                ))}
                {d.comments.length >= 10 && <div class="nx-dim">{t("只显示最近 10 条；更多去 GitHub 看")}</div>}
              </div>
            </>}
          </div></div>
        </>
      )}
    </section>
  );
}
