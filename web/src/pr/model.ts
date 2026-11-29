// PR 页的纯逻辑（不碰 DOM，model.test.ts 测）：地址解析、状态文案（照搬旧 web/pr.js 的 prStateTag / prCiTone / 合并性 / 评审结论）、
// diff 按文件切分与默认折叠。接口形状照 src/github-pr.ts（PrItem / PrDetail），前端只抄用到的字段。

/** GET /api/gh/prs 的一行（src/github-pr.ts PrItem） */
export interface PrListItem {
  repo: string; number: number; title: string; author: string; updatedAt: string;
  bucket: "review" | "mine";
  state?: "changes" | "conflict" | "ci-fail" | "ready" | "waiting";
  ignored?: boolean;
}
/** GET /api/gh/pr?repo=&num= （src/github-pr.ts PrDetail；失败是 500 + { ok:false, msg }） */
export interface PrDetailView {
  repo: string; number: number; title: string; body: string; author: string; branch: string; baseBranch: string;
  additions: number; deletions: number; mergeable: string; reviewDecision: string;
  checks: { name: string; state: string }[];
  files: { path: string; additions: number; deletions: number }[];
  comments: { author: string; body: string; at: string }[];
  url: string;
}
export type PrAction = "approve" | "request-changes" | "comment" | "merge";
export type Tone = "ok" | "warn" | "bad" | "";

/** pr:<owner/repo>#<num>（work-items.ts 的卡 id 同形） */
export function parsePrId(itemId: string): { repo: string; num: number } | null {
  const m = /^pr:([^\s#]+\/[^\s#]+)#(\d{1,9})$/.exec(itemId || "");
  return m ? { repo: m[1], num: Number(m[2]) } : null;
}

/** 列表里那一枚状态标签（旧 prStateTag）：等我 Review 优先；我的 PR 按可动性 */
export function bucketLabel(p: Pick<PrListItem, "bucket" | "state">): { tone: Tone; text: string } {
  if (p.bucket === "review") return { tone: "warn", text: "待 Review" };
  const M: Record<string, [Tone, string]> = { "ci-fail": ["bad", "CI 失败"], conflict: ["bad", "冲突"], changes: ["warn", "被要求修改"], ready: ["ok", "可合并"], waiting: ["", "等待中"] };
  const [tone, text] = M[p.state || ""] || ["", p.state || ""];
  return { tone, text };
}
export function mergeableLabel(m: string): { tone: Tone; text: string } | null {
  return m === "CONFLICTING" ? { tone: "bad", text: "冲突" } : m === "MERGEABLE" ? { tone: "ok", text: "可合并" } : null;
}
export function reviewLabel(d: string): { tone: Tone; text: string } | null {
  return d === "APPROVED" ? { tone: "ok", text: "已 Approve" } : d === "CHANGES_REQUESTED" ? { tone: "bad", text: "被要求修改" } : d === "REVIEW_REQUIRED" ? { tone: "warn", text: "需要 Review" } : null;
}
/** 一项检查的色调（旧 prCiTone） */
export function checkTone(state: string): Tone {
  const s = (state || "").toUpperCase();
  if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(s)) return "bad";
  if (["SUCCESS", "COMPLETED"].includes(s)) return "ok";
  return "warn";
}
/** 检查的一句话：全过 / N 项失败 / N 项进行中；没有检查返回空 */
export function checksSummary(checks: { state: string }[]): { tone: Tone; text: string } | null {
  if (!checks.length) return null;
  const bad = checks.filter((c) => checkTone(c.state) === "bad").length, pend = checks.filter((c) => checkTone(c.state) === "warn").length;
  if (bad) return { tone: "bad", text: `${bad} 项检查失败` };
  if (pend) return { tone: "warn", text: `${pend} 项检查进行中` };
  return { tone: "ok", text: `${checks.length} 项检查全过` };
}
/** 详情头的一句话（StatusLine 用）：先说要不要你动 */
export function headline(d: Pick<PrDetailView, "mergeable" | "reviewDecision" | "checks">, li?: Pick<PrListItem, "bucket" | "state" | "ignored"> | null): { tone: "wait" | "run" | "done" | "bad"; text: string } {
  if (li?.ignored) return { tone: "done", text: "已忽略（不再提醒）" };
  const cs = checksSummary(d.checks);
  if (d.mergeable === "CONFLICTING") return { tone: "bad", text: "有冲突，合并前要先解决" };
  if (cs?.tone === "bad") return { tone: "bad", text: cs.text };
  if (li?.bucket === "review") return { tone: "wait", text: "等你 Review" };
  if (d.reviewDecision === "CHANGES_REQUESTED") return { tone: "wait", text: "被要求修改" };
  if (d.reviewDecision === "APPROVED" && cs?.tone !== "warn") return { tone: "wait", text: "已 Approve，可以合并" };
  if (cs?.tone === "warn") return { tone: "run", text: cs.text };
  return { tone: "run", text: "等别人" };
}
/** 操作的回显文案：服务端成功回 msg（已合并（squash）/ 已 Approve…），没回就按动作补一句 */
export const ACTION_DONE: Record<PrAction, string> = { approve: "已 Approve", "request-changes": "已请求修改", comment: "已评论", merge: "已合并" };
/** request-changes / comment 必须带内容（服务端也拦，这里先挡住，省一趟 gh） */
export const needsBody = (a: PrAction) => a === "request-changes" || a === "comment";

/* ---- diff ---- */
export interface DiffFile { path: string; oldPath: string; lines: string[]; add: number; del: number; binary: boolean }
export interface DiffSplit { files: DiffFile[]; preamble: string[]; truncated: boolean }
const TRUNC = /^…\(diff 过大已截断/;

/** gh pr diff 的统一 diff → 按文件切。`diff --git a/x b/y` 起一个文件；新增 / 删除用 +++ / --- 里不是 /dev/null 的那一边 */
export function splitDiff(text: string): DiffSplit {
  const out: DiffSplit = { files: [], preamble: [], truncated: false };
  let cur: DiffFile | null = null;
  for (const line of String(text || "").replace(/\r/g, "").split("\n")) {
    if (TRUNC.test(line)) { out.truncated = true; continue; }
    const g = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (g) { cur = { path: g[2], oldPath: g[1], lines: [line], add: 0, del: 0, binary: false }; out.files.push(cur); continue; }
    if (!cur) { if (line.trim()) out.preamble.push(line); continue; }
    cur.lines.push(line);
    if (line.startsWith("+++ ")) { const p = line.slice(4).replace(/^b\//, ""); if (p !== "/dev/null") cur.path = p; continue; }
    if (line.startsWith("--- ")) { const p = line.slice(4).replace(/^a\//, ""); if (p !== "/dev/null") cur.oldPath = p; continue; }
    if (/^Binary files /.test(line)) { cur.binary = true; continue; }
    if (line.startsWith("+")) cur.add++;
    else if (line.startsWith("-")) cur.del++;
  }
  // 末尾的空行是 split 出来的，不是 diff 内容
  for (const f of out.files) while (f.lines.length > 1 && f.lines[f.lines.length - 1] === "") f.lines.pop();
  return out;
}
/** 单个文件超过这么多行默认收起；整份超过 BIG_TOTAL 行全部收起（只看文件清单，点哪个展开哪个） */
export const BIG_FILE = 300, BIG_TOTAL = 1500;
export function defaultOpen(files: DiffFile[]): boolean[] {
  const total = files.reduce((n, f) => n + f.lines.length, 0);
  return files.map((f) => total <= BIG_TOTAL && f.lines.length <= BIG_FILE && !f.binary);
}
/** 一行 diff 的类别：样式用 */
export function lineKind(line: string): "add" | "del" | "hunk" | "meta" | "ctx" {
  if (line.startsWith("@@")) return "hunk";
  if (/^(diff --git|index |\+\+\+ |--- |new file|deleted file|similarity|rename |old mode|new mode|Binary files)/.test(line)) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}
