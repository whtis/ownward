// Thread 订阅直通（P4，2026-11-03）：任务订阅自己的 PR，PR 上有动静就直接进这个任务，不用人转述。
// 不靠 GitHub 通知：通知只说「这个 PR 有动静」，不带评论内容，CI 也对不上是哪个提交。Kernel 直接 gh pr view 看订阅的 PR，
// 和上次看到的比。本人的新评论按原有规则追加，其他人的评论和 CI 只留上下文，检查状态只供查看。
// 这个文件只放纯逻辑（快照对比、谁的话算数、怎么写给 agent），调 gh 和推进在 pr-watch-runner.ts。

export interface PrComment { id: string; author: { login?: string; is_bot?: boolean }; body?: string; createdAt?: string; url?: string }
export interface PrReview { id: string; author: { login?: string; is_bot?: boolean }; body?: string; state?: string; submittedAt?: string }
export interface PrInline { id: string | number; reviewId?: string | number; user?: string; userType?: string; path?: string; line?: number | null; body?: string; createdAt?: string; url?: string }
export interface PrCheck { name?: string; context?: string; status?: string; conclusion?: string | null; state?: string; detailsUrl?: string; targetUrl?: string; workflowName?: string }
export interface PrSnapshot {
  state: string; url: string; headRefOid: string; baseRefName: string;
  comments: PrComment[]; reviews: PrReview[]; inline: PrInline[]; checks: PrCheck[];
  reviewDecision?: string; reviewRequested?: boolean; isDraft?: boolean;
}
/** 只保存当前提交的可展示证据。外部链接由仓库和编号重建，评论、检查详情链接永不透传。 */
export interface PrObservation {
  state: "open" | "ci" | "review" | "changes" | "failed" | "passed" | "closed" | "merged";
  check?: string; runId?: string;
}
export interface PrTracking {
  repo: string; number: string; state: PrObservation["state"] | "checking" | "untracked";
  checkedAt?: number; staleAt?: number; check?: string; runId?: string;
}
export interface PrSeen {
  ids: string[];
  observation?: PrObservation;
  failedHead?: string;
  greenHead?: string;
  at?: string;
  /** 首次完整快照的时间下界。旧版漏页、空页中的历史指令不能在升级后补发。 */
  baselineAt?: string;
  /** 本人的追加与快照一起落盘。Kernel 接收前保留原文和身份，重试不受后续编辑或新评论影响。 */
  pendingOwner?: { login: string; text: string; mutationId: string };
}
export interface FeedbackItem { who: string; where?: string; text: string; url?: string; kind: "comment" | "review" | "inline" }
type NewFeedback = FeedbackItem & { id: string };
export type PrEvent =
  | { kind: "feedback"; items: NewFeedback[] }
  | { kind: "ci-failed"; head: string; checks: { name: string; url?: string }[] }
  | { kind: "ci-green"; head: string };

/** threadKey：github:<owner>/<repo>#<number> */
export function prThreadKey(url: string): string | null {
  const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(String(url || ""));
  return m ? `github:${m[1]}/${m[2]}#${m[3]}` : null;
}
export function parseThreadKey(key: string): { repo: string; number: string } | null {
  const m = /^github:([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
  return m ? { repo: m[1], number: m[2] } : null;
}
/** 任务原文里带的 PR 链接（派发时就订阅上） */
export function prKeysInText(text: string): string[] {
  return [...new Set([...String(text || "").matchAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)].map((m) => prThreadKey(m[0])!).filter(Boolean))];
}

const isBot = (login?: string, isBotFlag?: boolean, type?: string) => isBotFlag === true || type === "Bot" || /\[bot\]$/i.test(login ?? "");
const FAIL = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const GREEN = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
export const PR_FEEDBACK_LIMIT = 400;
const SUBMITTED = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

export function assertPrCursor(seen: PrSeen | undefined): void {
  if (seen === undefined) return;
  const pending = seen?.pendingOwner;
  if (!seen || !Array.isArray(seen.ids) || seen.ids.length > PR_FEEDBACK_LIMIT
      || seen.ids.some(id => typeof id !== "string" || !/^[cri]:[\w.-]+$/.test(id))
      || [seen.at, seen.baselineAt].some(at => at !== undefined && (typeof at !== "string" || !Number.isFinite(Date.parse(at))))
      || (pending !== undefined && (!pending || typeof pending.login !== "string" || !pending.login.trim()
        || typeof pending.text !== "string" || !pending.text.startsWith("【PR 上你的新评论】\n")
        || typeof pending.mutationId !== "string" || !/^thread:[0-9a-f]{64}$/.test(pending.mutationId)))) {
    throw new Error("PR 订阅游标损坏，已停止本次投递");
  }
}

/**
 * 这次快照比上次多了什么。seen 为空（刚订阅）：现有的都记为看过，不当成新反馈——订阅之前的评论任务已经知道或者不相干。
 * 机器人的评论、只点了批准没写字的评审、行内评论的外壳评审（COMMENTED 且没正文）都不算反馈。
 */
export function diffPr(snap: PrSnapshot, seen: PrSeen | undefined, subscribedAt = 0): { events: PrEvent[]; seen: PrSeen } {
  assertPrCursor(seen);
  const baselineAt = seen?.baselineAt ?? seen?.at;
  const since = Math.max(subscribedAt, baselineAt ? Date.parse(baselineAt) : 0);
  const first = !seen || (!!subscribedAt && !baselineAt);
  const known = new Set(seen?.ids ?? []), items: NewFeedback[] = [];
  const consider = (id: string, publishedAt: string | undefined, item: FeedbackItem | null) => {
    if (!first && !known.has(id) && item && (!since || Date.parse(publishedAt ?? "") > since)) items.push({ ...item, id });
    known.add(id);
  };
  for (const c of snap.comments) consider(`c:${c.id}`, c.createdAt, isBot(c.author?.login, c.author?.is_bot) || !c.body?.trim() ? null : { kind: "comment", who: c.author?.login ?? "?", text: c.body.trim(), url: c.url });
  const submitted = new Map<string, PrReview>();
  for (const r of snap.reviews) {
    if (!SUBMITTED.has(r.state ?? "")) continue;
    submitted.set(String(r.id), r);
    const body = r.body?.trim() ?? "", changes = r.state === "CHANGES_REQUESTED";
    consider(`r:${r.id}`, r.submittedAt, isBot(r.author?.login, r.author?.is_bot) || (!body && !changes) ? null : { kind: "review", who: r.author?.login ?? "?", text: body || "要求修改（具体意见见行内评论）", where: changes ? "要求修改" : undefined });
  }
  for (const l of snap.inline) {
    // 行内评论可在评审草稿中提前创建。父评审真正提交前不执行，也不记已读。
    const review = submitted.get(String(l.reviewId));
    if (!review) continue;
    consider(`i:${l.id}`, review.submittedAt, isBot(l.user, undefined, l.userType) || !l.body?.trim() ? null : { kind: "inline", who: l.user ?? "?", where: l.path ? `${l.path}${l.line ? `:${l.line}` : ""}` : undefined, text: l.body.trim(), url: l.url });
  }
  // 不能淘汰仍可能出现在下一页的旧 id，否则旧评论会再次触发自动追加。
  if (known.size > PR_FEEDBACK_LIMIT) throw new Error(`PR 订阅游标超过 ${PR_FEEDBACK_LIMIT} 条，跳过整份快照`);
  const events: PrEvent[] = [];
  if (items.length) events.push({ kind: "feedback", items });
  // CI 只看当前提交：同一个提交红过一次就只报一次；推了新提交再看
  const checks = snap.checks.map((c) => ({ name: c.name || c.context || "?", url: c.detailsUrl || c.targetUrl, done: c.status ? c.status === "COMPLETED" : !!c.state && c.state !== "PENDING" && c.state !== "EXPECTED", result: (c.conclusion || c.state || "").toUpperCase() }));
  const next: PrSeen = { ids: [...known], baselineAt, failedHead: seen?.failedHead, greenHead: seen?.greenHead };
  const failed = checks.filter((c) => c.done && FAIL.has(c.result));
  if (failed.length && seen?.failedHead !== snap.headRefOid) { events.push({ kind: "ci-failed", head: snap.headRefOid, checks: failed.map((c) => ({ name: c.name, url: c.url })) }); next.failedHead = snap.headRefOid; }
  else if (checks.length && checks.every((c) => c.done && GREEN.has(c.result)) && seen?.greenHead !== snap.headRefOid) { events.push({ kind: "ci-green", head: snap.headRefOid }); next.greenHead = snap.headRefOid; }
  return { events, seen: next };
}

/** 评论正文去掉 HTML 注释和标签（机器人和模板爱塞 <!-- --> / <details> / <picture>），留 markdown */
export function plainBody(s: string): string {
  return String(s || "").replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?(?:details|summary|picture|source|img|br|div|span|sub|sup|p)\b[^>]*>/gi, "").replace(/\n{3,}/g, "\n\n").trim();
}
/** 写给 agent 的话：谁、在哪、说了什么；CI 给检查项和看日志的办法 */
export function feedbackText(key: string, items: readonly FeedbackItem[]): string {
  const k = parseThreadKey(key);
  return [`PR ${k ? `${k.repo}#${k.number}` : key} 上的新反馈：`, ...items.map((x) => { const t = plainBody(x.text); return `- @${x.who}${x.where ? `（${x.where}）` : ""}：${t.length > 1500 ? `${t.slice(0, 1500)}…` : t}`; })].join("\n");
}
export function ciFailedText(key: string, ev: Extract<PrEvent, { kind: "ci-failed" }>): string {
  const k = parseThreadKey(key);
  const runIds = [...new Set(ev.checks.map((c) => /\/runs\/(\d+)/.exec(c.url ?? "")?.[1]).filter(Boolean))];
  return [`PR ${k ? `${k.repo}#${k.number}` : key} 的 CI 没过（提交 ${ev.head.slice(0, 8)}）：`, ...ev.checks.map((c) => `- ${c.name}${c.url ? `：${c.url}` : ""}`),
    runIds.length ? `看失败日志：${runIds.map((id) => `gh run view ${id} --log-failed${k ? ` -R ${k.repo}` : ""}`).join("；")}` : "", "先复现、找到原因再改，不要为了让 CI 过去而改测试。"].filter(Boolean).join("\n");
}
/** 谁的话算数：订阅者本人（gh 登录的那个人）的评论是指令，别人的是上下文。机器人前面已经滤掉了 */
export function fromOwner(items: readonly FeedbackItem[], self: string): boolean { return !!self && items.length > 0 && items.every((x) => x.who === self); }
