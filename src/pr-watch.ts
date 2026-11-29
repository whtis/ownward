// Thread 订阅直通（P4，2026-11-03）：任务订阅自己的 PR，PR 上有动静就直接进这个任务，不用人转述。
// 不靠 GitHub 通知：通知只说「这个 PR 有动静」，不带评论内容，CI 也对不上是哪个提交。Kernel 直接 gh pr view 看订阅的 PR，
// 和上次看到的比：新的人工评论 / 要求修改的评审 → 流水线从「修改」重新走（普通任务当一句追加）；当前提交 CI 变红 → 带着失败的检查项回「修改」；
// CI 变绿而合 integration 还没成 → 补合。
// 这个文件只放纯逻辑（快照对比、谁的话算数、怎么写给 agent），调 gh 和推进在 pr-watch-runner.ts。

export interface PrComment { id: string; author: { login?: string; is_bot?: boolean }; body?: string; createdAt?: string; url?: string }
export interface PrReview { id: string; author: { login?: string; is_bot?: boolean }; body?: string; state?: string; submittedAt?: string }
export interface PrInline { id: string | number; user?: string; userType?: string; path?: string; line?: number | null; body?: string; createdAt?: string; url?: string }
export interface PrCheck { name?: string; context?: string; status?: string; conclusion?: string | null; state?: string; detailsUrl?: string; targetUrl?: string; workflowName?: string }
export interface PrSnapshot { state: string; url: string; headRefOid: string; baseRefName: string; comments: PrComment[]; reviews: PrReview[]; inline: PrInline[]; checks: PrCheck[] }
export interface PrSeen { ids: string[]; failedHead?: string; greenHead?: string; at?: string }
export interface FeedbackItem { who: string; where?: string; text: string; url?: string; kind: "comment" | "review" | "inline" }
export type PrEvent =
  | { kind: "feedback"; items: FeedbackItem[] }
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
const SEEN_CAP = 400;

/**
 * 这次快照比上次多了什么。seen 为空（刚订阅）：现有的都记为看过，不当成新反馈——订阅之前的评论任务已经知道或者不相干。
 * 机器人的评论、只点了批准没写字的评审、行内评论的外壳评审（COMMENTED 且没正文）都不算反馈。
 */
export function diffPr(snap: PrSnapshot, seen: PrSeen | undefined): { events: PrEvent[]; seen: PrSeen } {
  const known = new Set(seen?.ids ?? []), first = !seen, items: FeedbackItem[] = [], ids: string[] = [];
  const consider = (id: string, item: FeedbackItem | null) => { ids.push(id); if (!first && !known.has(id) && item) items.push(item); };
  for (const c of snap.comments) consider(`c:${c.id}`, isBot(c.author?.login, c.author?.is_bot) || !c.body?.trim() ? null : { kind: "comment", who: c.author?.login ?? "?", text: c.body.trim(), url: c.url });
  for (const r of snap.reviews) {
    const body = r.body?.trim() ?? "", changes = r.state === "CHANGES_REQUESTED";
    consider(`r:${r.id}`, isBot(r.author?.login, r.author?.is_bot) || (!body && !changes) || r.state === "APPROVED" && !body ? null : { kind: "review", who: r.author?.login ?? "?", text: body || "要求修改（具体意见见行内评论）", where: changes ? "要求修改" : undefined });
  }
  for (const l of snap.inline) consider(`i:${l.id}`, isBot(l.user, undefined, l.userType) || !l.body?.trim() ? null : { kind: "inline", who: l.user ?? "?", where: l.path ? `${l.path}${l.line ? `:${l.line}` : ""}` : undefined, text: l.body.trim(), url: l.url });
  const events: PrEvent[] = [];
  if (items.length) events.push({ kind: "feedback", items });
  // CI 只看当前提交：同一个提交红过一次就只报一次；推了新提交再看
  const checks = snap.checks.map((c) => ({ name: c.name || c.context || "?", url: c.detailsUrl || c.targetUrl, done: c.status ? c.status === "COMPLETED" : !!c.state && c.state !== "PENDING" && c.state !== "EXPECTED", result: (c.conclusion || c.state || "").toUpperCase() }));
  const next: PrSeen = { ids: [...new Set([...(seen?.ids ?? []), ...ids])].slice(-SEEN_CAP), failedHead: seen?.failedHead, greenHead: seen?.greenHead };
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
export function fromOwner(items: readonly FeedbackItem[], self: string): boolean { return !!self && items.some((x) => x.who === self); }
