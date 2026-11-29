// 收件箱列表的纯逻辑：分组（按状态 / 按项目）、家族代表条、过滤、「全部」模式、角色色、每行的字形与一句状态、默认选中、默认视图、输入对象。
// 和渲染分开放、有单测（list-model.test.ts）：分组错了会悄悄吞掉一件事，肉眼看不出来。
// 判列 / 标题 / 结论都是服务端投影（src/work-items.ts）给的，这里不重判——只决定怎么排、怎么筛、怎么说。
import type { DecisionView, DevRecentItem, WorkColumn, WorkItem } from "../types.ts";
import type { View } from "../route.ts";
import { approvalPolicy } from "../state/approval-policy.ts";
import { clipSmart } from "./headline-clip.ts";
import { DEFAULT_ASSISTANT_NAME, assistantName } from "../state/assistant-name.ts";

/** W6（DESIGN.md §10）：服务端投影加的 headline（模型一句话标题）与 family（同原话 24h 内重复派发归并）。
 *  还没合进来时按旧行为：标题退回原话前 24 字、不折家族。diffstat 同理——服务端给了才画，没有不编 */
export type WorkItemX = WorkItem & {
  headline?: string;
  family?: { key: string; count: number; ids: string[]; latest: boolean };
  diffstat?: { add: number; del: number };
};

/** 角色色：与旧 web convRoleColor 的兜底算法逐字一致（同一个角色两个前端一个颜色）。角色自配色这一批还没接 */
export const ROLE_PALETTE = ["#3F8E9B", "#5B74C9", "#B8743F", "#4F9A6E", "#8B6BC2", "#B5557A", "#7A6FBF", "#6B8E3F"];
export function roleColor(roleName?: string, project?: string): string {
  let h = 0;
  for (const ch of String(roleName || project || "?")) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return ROLE_PALETTE[h % ROLE_PALETTE.length];
}
/** 头像上那一个字：主助手取它名字的第一个字，PR 卡固定 PR，其余取谁在办的第一个字 */
export function whoName(it: Pick<WorkItem, "kind" | "who">): string {
  return it.kind === "ask" ? assistantName() : it.who?.roleName || it.who?.project || "";
}
export function avatarChar(name: string): string {
  return (Array.from(String(name || "?").trim())[0] || "?").toUpperCase();
}

/* ---------------- 标题、时间、diffstat ---------------- */
/** 截 n 字（按码点）加省略号：和服务端标题同一套规则（src/headline-clip.ts）——不劈开标识符、不拆成对的括号 / 反引号，
 *  Latin 为主的按词截到 40 字符。没截就原样（只并空白） */
export function clipTitle(s: string, n = 24): string {
  const line = String(s || "").replace(/\s+/g, " ").trim(), r = clipSmart(line, n);
  return r.clipped ? `${r.text}…` : line;
}
/** 列表标题：headline（模型一句话）优先；没有就原话前 24 字（DESIGN §10） */
export function headlineOf(it: Pick<WorkItemX, "headline" | "title">): string {
  return String(it.headline || "").trim() || clipTitle(it.title, 24);
}
/** 相对时间（DESIGN §10）：< 1 分钟「刚刚」，< 24 小时相对；再往后返回空串，由调用方画 MM-DD HH:mm（time.ts formatTime short，时区按 daemon） */
export function relAge(value: number | string | null | undefined, now = Date.now(), tr: Tr = fill): string {
  const ms = typeof value === "number" ? value : Date.parse(String(value || ""));
  if (!Number.isFinite(ms) || !ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return tr("刚刚");
  if (s < 3600) return tr("{0} 分钟", Math.floor(s / 60));
  if (s < 86400) return tr("{0} 小时", Math.floor(s / 3600));
  return "";
}
/** 服务端给了 diffstat 才画；形状不对就当没有 */
export function diffstatOf(it: Pick<WorkItemX, "diffstat">): { add: number; del: number } | null {
  const d = it.diffstat;
  return d && typeof d.add === "number" && typeof d.del === "number" && (d.add > 0 || d.del > 0) ? { add: d.add, del: d.del } : null;
}

/* ---------------- 「全部」模式补的行 ---------------- */
/** 「全部」模式：/api/dev/recent 里没上看板的会话补成一行（看板只收最近 3 天、且线程卡按问切开）。
 *  评审 L3：判列只有服务端（src/work-items.ts）能做——它看流水线、失败是否看过、线程切片，这里拿不到那些，原来本地按
 *  exitCode / uncertain 猜的列和看板口径对不上。现在只摆服务端给的事实：有待处理 → 待批准 / 待答复；本轮在跑 → 在办；
 *  其余判不出，状态写「—」。column 只是类型要的占位（标 unjudged），不进任何「这一列」的判断 */
export function recentAsItem(r: DevRecentItem): WorkItem {
  const pending = r.runnerState?.pending?.length || 0;
  const running = r.runnerState?.turn === "running";
  return {
    id: r.id, kind: "task", title: r.askTitle || r.title || r.id,
    who: { roleName: r.roleName || "", project: r.project, ...(r.roleId ? { roleId: r.roleId } : {}) },
    column: pending ? "needs-you" : running ? "running" : "done", unjudged: true,
    reason: pending ? (r.runnerState.pending.some((p) => p?.toolName === "AskUserQuestion") ? "待答复" : "待批准") : running ? "在办" : "",
    pending, nodes: [], conclusion: /^(我|Me)[：:]/.test(r.last || "") ? "" : String(r.last || "").replace(/\s+/g, " ").slice(0, 160),
    lastAt: r.lastAt, startedAt: r.startedAt, links: { sessionId: r.id }, seen: true, fresh: false, acts: [],
    ...(r.automated ? { automated: true as const } : {}),
  };
}

/** mode：inbox = 只看看板窗口（最近 3 天）；all = 含更早的会话（搜索时自动含）。source：human = 人工交办，auto = 自动运行 */
export type ListFilter = { query: string; role: string; mode: "inbox" | "all"; project?: string; source?: "" | "human" | "auto" };

/** 搜索：标题 / 一句话标题 / 谁在办 / 项目，大小写不敏感，空格分词都要命中 */
export function matchesQuery(it: WorkItemX, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${it.title} ${it.headline || ""} ${whoName(it)} ${it.who?.project || ""} ${it.id}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** 「全部」= 看板上的全部 + recent 里没上看板的会话（同一个会话已经有任务卡或线程卡的不再补） */
export function mergeAll(items: WorkItem[], recent: DevRecentItem[]): WorkItem[] {
  const covered = new Set(items.map((x) => x.links?.sessionId || x.id));
  const extra = recent.filter((r) => !covered.has(r.id)).map(recentAsItem);
  return [...items, ...extra].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

export function roleOptions(items: WorkItem[]): string[] {
  return [...new Set(items.map(whoName).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/* ---------------- 分组 ---------------- */
/** 状态桶（DESIGN §6 分组头）：需要你 / 在跑 / 待看（有结论没看）/ PR（7 天没动静的，默认收起，空了不画）/ 已完成（看过了）。每件事恰好落一个桶。
 *  判列在服务端（src/work-items.ts：失败 24h、PR 7 天的老化都在那里），这里只按 column / seen / kind 分 */
export type Bucket = "needs-you" | "running" | "review" | "pr" | "done";
export const BUCKETS: { key: Bucket; label: string }[] = [
  { key: "needs-you", label: "需要你" },
  { key: "running", label: "在跑" },
  { key: "review", label: "待看" },
  { key: "pr", label: "PR" },
  { key: "done", label: "已完成" },
];
const RANK: Record<Bucket, number> = { "needs-you": 0, running: 1, review: 2, pr: 3, done: 4 };
export function bucketOf(it: Pick<WorkItem, "column" | "seen"> & { aged?: WorkItem["aged"] }): Bucket {
  if (it.column === "running") return "running";
  // 需要你那一列「知道了」过的（失败已确认）等于收口了：和看过的结论一起进已完成
  if (it.column === "needs-you") return it.seen ? "done" : "needs-you";
  if (it.aged === "pr" && !it.seen) return "pr";   // 服务端标的：超过 7 天没动静、没点「不再提醒」的 PR
  return it.seen ? "done" : "review";
}
/** 失败（服务端 failed，没看过）：不管在需要你还是降到了待看，都是红 ✕ + 危险色原因（DESIGN §1.10 失败不许折没）。
 *  只认字段，不拿 reason 文案猜——主助手的「没办成 / 出错了 / 被停掉了」就是被正则漏掉的（W8 评审 H1） */
const failedUnseen = (it: Pick<WorkItem, "seen" | "failed">) => it.failed === true && !it.seen;
const byTime = (a: WorkItem, b: WorkItem) => (b.lastAt || 0) - (a.lastAt || 0);
/** 已完成默认折叠，展开只给最近这么多条 */
export const DONE_SHOWN = 18;

/** 家族（DESIGN §10 归并）：收件箱只摆代表条（family.latest），其余折在 ×n 里；没有 family 字段的每条都是自己 */
export const isRep = (it: Pick<WorkItemX, "family">) => !it.family || it.family.latest === true;
/** 列表上单独成行的卡：家族折起来只留代表条。pass 是搜索 / 筛选 */
export function listReps(items: readonly WorkItemX[], pass: (it: WorkItemX) => boolean = () => true, searching = false): WorkItemX[] {
  const matching = items.filter((it) => (searching || isRep(it)) && pass(it)), visible = new Set(matching.map((it) => it.id));
  return matching.filter((it) => !it.collaboration || it.collaboration.rootTaskId === it.id || !visible.has(it.collaboration.rootTaskId));
}

/** 族内其它条（不含代表），按时间倒序 */
export function familyMembers(items: WorkItemX[], key: string): WorkItemX[] {
  return items.filter((x) => x.family?.key === key && x.family.latest !== true).sort(byTime);
}
/** 代表条上 ×n 的 n（服务端 count；没有 family 就不画） */
export function familyCount(it: Pick<WorkItemX, "family">): number {
  return it.family && it.family.count > 1 ? it.family.count : 0;
}

export type GroupMode = "status" | "project" | "role";
export type Group = {
  /** 状态桶的 key、`project:<名>`，或「全部」 */
  key: Bucket | "all" | `project:${string}`;
  label: string;
  bucket?: Bucket;
  project?: string;
  role?: string;
  items: WorkItemX[];
  /** 组里总数（已完成折叠时 items 只有前 DONE_SHOWN 条，count 仍是全部） */
  count: number;
  hidden: number;
};
export const NO_PROJECT = "（无项目）";
/** 按项目分组时的组名：主助手的问单独一组 */
export function projectOf(it: Pick<WorkItem, "kind" | "who">): string {
  if (it.kind !== "ask") return it.who?.project || NO_PROJECT;
  // 缺省名 Ownward 和 ownward 项目组只差大小写：带上「主助手」区分；改过名（如「Tis 的工作伙伴」）就直接用名字
  const n = assistantName();
  return n === DEFAULT_ASSISTANT_NAME ? `${n} 主助手` : n;
}

const passOf = (f: Pick<ListFilter, "query" | "role" | "project" | "source">) => (it: WorkItemX) =>
  matchesQuery(it, f.query) && (!f.role || whoName(it) === f.role) && (!f.project || projectOf(it) === f.project)
  && (!f.source || (f.source === "auto" ? !!it.automated : !it.automated));

/** 按状态：四组竖排，组内按服务端的顺序（已完成按时间倒序、只露最近 DONE_SHOWN 条） */
export function groupByStatus(items: WorkItemX[], f: Pick<ListFilter, "query" | "role" | "project" | "source">): Group[] {
  const reps = listReps(items, passOf(f), !!f.query.trim());
  return BUCKETS.map((b) => statusGroup(b, reps.filter((it) => bucketOf(it) === b.key)))
    .filter((g) => g.key !== "pr" || g.count > 0);
}

function statusGroup(b: (typeof BUCKETS)[number], list: WorkItemX[], selected?: string | null): Group {
  if (b.key === "done" || b.key === "pr") list.sort(byTime);
  const shown = b.key === "done" ? list.slice(0, DONE_SHOWN) : list;
  const current = selected && list.find((it) => it.id === selected);
  if (current && !shown.includes(current)) shown.push(current);
  return { key: b.key, label: b.label, bucket: b.key, items: shown, count: list.length, hidden: list.length - shown.length };
}

/** 侧栏按状态独立归并。不同状态的子事项或重复派发各有入口，当前深链也保留准确的行。 */
export function sidebarGroups(items: WorkItemX[], selected: WorkItemX | null): Group[] {
  const board = visibleForList(items, "status");
  if (selected && !board.some((it) => it.id === selected.id)) board.push(selected);
  const order = ["running", "needs-you", "review", "done", "pr"] as const;
  return order.map((key) => {
    const bucket = BUCKETS.find((b) => b.key === key)!;
    const members = board.filter((it) => bucketOf(it) === key);
    // Each waiting row can carry its own decision, even within one family or collaboration.
    if (key === "needs-you") return statusGroup(bucket, members);
    const families = new Map<string, WorkItemX>();
    for (const it of members) {
      if (!it.family) continue;
      const prior = families.get(it.family.key);
      if (!prior || it.family.latest || (!prior.family?.latest && byTime(it, prior) < 0)) families.set(it.family.key, it);
    }
    const reps = members.filter((it) => !it.family || families.get(it.family.key) === it);
    const ids = new Set(reps.map((it) => it.id));
    const visible = reps.filter((it) => !it.collaboration || it.collaboration.rootTaskId === it.id || !ids.has(it.collaboration.rootTaskId));
    const current = members.find((it) => it.id === selected?.id);
    if (current && !visible.includes(current)) visible.push(current);
    return statusGroup(bucket, visible, selected?.id);
  }).filter((g) => g.key !== "pr" || g.count > 0);
}
/** 按项目：每个项目一组；组内 需要你 > 在跑 > 待看 > 已完成 再按时间；组按「最要紧的那条」再按最近动静排 */
export function groupByProject(items: WorkItemX[], f: Pick<ListFilter, "query" | "role" | "project" | "source">): Group[] {
  const pass = passOf(f);
  const m = new Map<string, WorkItemX[]>();
  for (const it of listReps(items, pass, !!f.query.trim())) {
    const p = projectOf(it);
    if (!m.has(p)) m.set(p, []);
    m.get(p)!.push(it);
  }
  const groups: Group[] = [...m].map(([p, list]) => {
    list.sort((a, b) => RANK[bucketOf(a)] - RANK[bucketOf(b)] || byTime(a, b));
    return { key: `project:${p}` as const, label: p, project: p, items: list, count: list.length, hidden: 0 };
  });
  const latest = (g: Group) => Math.max(0, ...g.items.map((x) => x.lastAt || 0));
  return groups.sort((a, b) => RANK[bucketOf(a.items[0]!)] - RANK[bucketOf(b.items[0]!)] || latest(b) - latest(a));
}
/**
 * 收件箱：按状态或按项目分组（mode）；「全部」模式：不分组，按时间倒序，看过的也在（实际画的是 observe/AllList，这里只为不变量）。
 * 不变量（有测试盯着）：收件箱模式下，每个代表条恰好出现在一个组里；一件都不会被筛选以外的原因吞掉。
 */
export function groupItems(items: WorkItemX[], recent: DevRecentItem[], f: ListFilter, mode: GroupMode = "status"): Group[] {
  if (f.mode === "all") {
    const all = mergeAll(items, recent).filter(passOf(f));
    return [{ key: "all", label: "全部", items: all, count: all.length, hidden: 0 }];
  }
  return mode === "project" ? groupByProject(items, f) : mode === "role" ? groupByRole(items, f) : groupByStatus(items, f);
}
/** 按角色：每个角色（没有角色的按项目）一组，组内 需要你 > 在跑 > 待看 > 已完成 再按时间；组排序同按项目 */
export function groupByRole(items: WorkItemX[], f: Pick<ListFilter, "query" | "role" | "project" | "source">): Group[] {
  const pass = passOf(f);
  const m = new Map<string, WorkItemX[]>();
  for (const it of listReps(items, pass, !!f.query.trim())) {
    const r = whoName(it) || NO_PROJECT;
    if (!m.has(r)) m.set(r, []);
    m.get(r)!.push(it);
  }
  const groups: Group[] = [...m].map(([r, list]) => {
    list.sort((a, b) => RANK[bucketOf(a)] - RANK[bucketOf(b)] || byTime(a, b));
    return { key: `project:role:${r}` as Group["key"], label: r, role: r, items: list, count: list.length, hidden: 0 };
  });
  const latest = (g: Group) => Math.max(0, ...g.items.map((x) => x.lastAt || 0));
  return groups.sort((a, b) => RANK[bucketOf(a.items[0]!)] - RANK[bucketOf(b.items[0]!)] || latest(b) - latest(a));
}
/** 主助手没派出去的话（kind=ask，每句一张）：只在按状态分组里露「还要处理的」（需要你 / 在跑 / 待看），看过的不再占已完成；
 *  按项目 / 角色分组里不露——它们属于「对话」区那一行（那一行带「等你」/「正在安排」）。其余照旧 */
export function visibleForList(items: WorkItemX[], mode: GroupMode): WorkItemX[] {
  return items.filter((it) => it.kind !== "ask" || (mode === "status" && bucketOf(it) !== "done"));
}
/** 项目 / 角色下拉的选项：名字 + 条数（代表条），按条数倒序 */
export function filterOptions(items: WorkItemX[], by: "project" | "role"): { name: string; count: number }[] {
  const m = new Map<string, number>();
  for (const it of items) {
    if (!isRep(it) || it.kind === "ask") continue;
    const k = by === "project" ? it.who?.project : whoName(it);
    if (k) m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
/** 一组里实际画的行：代表条 + 展开了的家族成员（紧跟在代表条下面，缩进一级） */
export type ListRow = { it: WorkItemX; sub: boolean };
export function rowsOf(g: Group, all: WorkItemX[], expanded: readonly string[]): ListRow[] {
  const out: ListRow[] = [];
  for (const it of g.items) {
    out.push({ it, sub: false });
    const key = it.family?.key;
    if (key && familyCount(it) && expanded.includes(key)) for (const m of familyMembers(all, key)) out.push({ it: m, sub: true });
  }
  return out;
}

/** 可以「全部标为看过」的：待看组里的（有结论没看）。 */
/** 不含降下来的失败（W8 评审 M4）：失败要一条条看过再标，不许被「全部标为看过」一键清掉（§1.10）——它们的「标记已读」在卡上 */
export const unseenDone = (g: Group) => g.items.filter((x) => x.column === "done" && !x.seen && !x.failed).map((x) => x.id);

/** 「需要你」里的工作——轨徽标、工作页、今日页「工作 a」三处同一个函数（W8 评审 M9）：
 *  需要你的代表条（家族折起来只算一条）按 sessionId 合并（同一会话只算一件），pending Decision 对上了就并进那件事，
 *  对不上看板的 Decision 也算一件（它是真的在等你）。顺序：Decision 按等待时长 → 其余工作项按服务端顺序 */
export type NeedsWork = { sid: string; item: WorkItemX | null; decision: DecisionView | null };
const sessionKey = (it: Pick<WorkItem, "id" | "links">) => it.links?.sessionId || it.id;
export function needsYouWork(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[] = []): NeedsWork[] {
  const bySession = new Map<string, WorkItemX>();
  const all = new Map((items || []).flatMap((it) => [[it.id, it], [sessionKey(it), it]] as [string, WorkItemX][]));
  for (const it of listReps(items || [])) {
    if (it.unjudged || bucketOf(it) !== "needs-you") continue;
    const sid = sessionKey(it);
    if (!bySession.has(sid)) bySession.set(sid, it);
  }
  const first = new Map<string, DecisionView>();
  for (const d of decisions) {
    if (d.state !== "pending") continue;
    const sid = d.sessionId || d.taskId, cur = first.get(sid);
    if (!cur || d.requestedAt < cur.requestedAt) first.set(sid, d);
  }
  const out: NeedsWork[] = [], taken = new Set<string>();
  for (const d of [...first.values()].sort((x, y) => (x.requestedAt < y.requestedAt ? -1 : x.requestedAt > y.requestedAt ? 1 : 0))) {
    const original = all.get(d.sessionId || d.taskId) || all.get(d.taskId);
    const root = original?.collaboration ? all.get(original.collaboration.rootTaskId) : undefined;
    const item = root && bySession.has(sessionKey(root)) ? root : bySession.get(d.sessionId || d.taskId) || bySession.get(d.taskId) || null;
    const sid = item ? sessionKey(item) : d.sessionId || d.taskId;
    if (taken.has(sid)) continue;
    taken.add(sid);
    out.push({ sid, item, decision: d });
  }
  for (const [sid, it] of bySession) if (!taken.has(sid)) { taken.add(sid); out.push({ sid, item: it, decision: null }); }
  return out;
}
/** 轨上「工作」的暖色徽标 = needsYouWork 的件数 */
export function needsYouCount(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[] = []): number {
  return needsYouWork(items, decisions).length;
}
/** 默认选中（DESIGN §11.1）：第一条需要你，没有就最近一条待看；都没有 → null（主区画真空态）。f：当前的搜索 / 角色筛选（今日页点项目进来会带角色） */
export function defaultSelection(items: WorkItemX[], f: Pick<ListFilter, "query" | "role"> = { query: "", role: "" }): WorkItemX | null {
  const pass = passOf(f);
  const reps = listReps(items, pass);
  return reps.find((it) => bucketOf(it) === "needs-you") || reps.filter((it) => bucketOf(it) === "review").sort(byTime)[0] || null;
}
/** 真空态下面那几条「最近已收口」 */
export function recentClosed(items: WorkItemX[], n = 3): WorkItemX[] {
  return listReps(items).filter((it) => it.column === "done").sort(byTime).slice(0, n);
}

/* ---------------- 字形与状态 ---------------- */
export type StatusTone = "wait" | "run" | "done" | "bad";
/** 列表行与详情头的那一句状态：等你说为什么等你；在跑说走到哪；有结论给结论第一句 */
export function itemStatus(it: WorkItem): { tone: StatusTone; text: string; count?: number } {
  // 补出来的行：只认服务端给的两个事实（有待处理 / 本轮在跑），其余判不出就是「—」，不拿最后一句话冒充结论
  if (it.unjudged && !it.pending && it.column !== "running") return { tone: "done", text: "—" };
  if (it.column === "needs-you") {
    const bad = failedUnseen(it) || /失败|没过|待确认/.test(it.reason);   // 后半截只为 PR「CI 没过」这类不是任务失败的理由
    return { tone: bad ? "bad" : "wait", text: it.reason || "等你处理", ...(it.pending > 1 ? { count: it.pending } : {}) };
  }
  if (failedUnseen(it)) return { tone: "bad", text: it.reason || "失败" };
  if (it.column === "running") {
    const cur = it.nodes.find((n) => n.state === "running");
    return { tone: "run", text: cur && it.nodes.length > 2 ? `${cur.label}${cur.model ? ` · ${cur.model}` : ""}` : it.reason || "在办" };
  }
  return { tone: "done", text: it.conclusion || it.reason || "有结论" };
}

/** 状态字形（DESIGN §5，列表、卡头、轨徽标共用一套） */
export type Glyph = "half" | "diamond" | "fork" | "dot" | "open" | "check" | "x";
export type GlyphTone = "attention" | "accent" | "primary" | "tertiary" | "danger";
export function glyphOf(it: WorkItem): { glyph: Glyph; tone: GlyphTone } {
  const b = bucketOf(it);
  if (b === "running") return { glyph: "dot", tone: "accent" };
  if (b === "pr") return { glyph: "fork", tone: "tertiary" };   // 暖色只给需要你（§1.2）：折起来的旧 PR 用 tertiary
  if (b === "needs-you") {
    if (itemStatus(it).tone === "bad") return { glyph: "x", tone: "danger" };
    if (it.kind === "pr") return { glyph: "fork", tone: "attention" };
    if (it.pending > 0) return { glyph: "half", tone: "attention" };
    return { glyph: "diamond", tone: "attention" };   // 拍板：待上线 / 流水线停下 / 论证 / 可发布放行
  }
  if (failedUnseen(it)) return { glyph: "x", tone: "danger" };
  return b === "review" ? { glyph: "open", tone: "primary" } : { glyph: "check", tone: "tertiary" };
}
/** 第二行末尾那一句（DESIGN §1.5）：需要你用暖色、失败用危险色、其余 tertiary。ask = 第一条 pending Decision 的那句（pendingSentence），有就优先 */
export function rowStatus(it: WorkItem, ask = ""): { tone: StatusTone; text: string } {
  const st = itemStatus(it);
  if (st.tone === "bad") return { tone: "bad", text: clipTitle(st.text, 28) };
  if (it.column === "needs-you") return { tone: "wait", text: clipTitle(ask || st.text, 28) };
  if (it.column === "running") return { tone: "run", text: clipTitle(st.text, 28) };
  return { tone: "done", text: clipTitle(st.text, 28) };
}

/* ---------------- 手机胶囊 ---------------- */
/** Decision 投影上可能带的两个字段（审批坞那一侧加的）；拿不到就按「不能一键放行」 */
export type DecisionX = DecisionView & { rememberLimit?: "none" | "session" | "any"; risky?: boolean; risk?: string };
/** 工作列表页底部胶囊：第一条待处理；只有「策略判问（policy.verdict=ask）且非高危」的才给「允许一次」，其余只给「看」。
 *  quickAllow = config.approval.mobileQuickAllow（/api/state.approval；老 daemon 没这个字段按开）：关掉时永远只给「看」。
 *  rememberLimit 只有 any 才算非高危：session 是高危；none 可能是 always-ask 档的高危（approval.highRisk），也可能归纳不出规则键——都不一键放行 */
export function capsuleFor(ds: readonly DecisionView[], quickAllow: boolean = approvalPolicy.value?.mobileQuickAllow !== false): { d: DecisionX; oneTap: boolean } | null {
  const pend = ds.filter((d) => d.state === "pending").sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0));
  const d = pend[0] as DecisionX | undefined;
  if (!d) return null;
  const asked = d.policy?.verdict === "ask";
  const risky = d.risky === true || d.risk === "high" || (d.rememberLimit !== undefined && d.rememberLimit !== "any");
  const known = d.rememberLimit !== undefined || d.risky !== undefined || d.risk !== undefined;
  return { d, oneTap: quickAllow && d.kind !== "question" && asked && known && !risky };
}

/** 进来先看什么：等你 / 在跑 → 对话（要你动手、或想看它在干嘛）；有结论 → 结论。ask / PR 卡没有会话，只有结论 */
export function defaultView(it: Pick<WorkItem, "kind" | "column" | "unjudged"> | null | undefined): View {
  if (!it || it.unjudged) return "chat";
  if (it.kind === "ask" || it.kind === "pr") return "conclusion";
  return it.column === "done" ? "conclusion" : "chat";
}
export function availableViews(it: Pick<WorkItem, "kind"> | null | undefined): View[] {
  return !it || it.kind === "ask" || it.kind === "pr" ? ["conclusion"] : ["conclusion", "chat", "process"];
}

/** 输入框发到哪：任务 / 线程 → 那个会话；ask 卡 → 主助手；PR 卡 → 没有输入框 */
export type ComposeTarget = { kind: "session"; sessionId: string } | { kind: "assistant" } | { kind: "none" };
export function composeTarget(it: Pick<WorkItem, "kind" | "links" | "id"> | null | undefined): ComposeTarget {
  if (!it || it.kind === "pr") return { kind: "none" };
  if (it.kind === "ask") return { kind: "assistant" };
  const sid = it.links?.sessionId || (it.kind === "task" ? it.id : "");
  return sid ? { kind: "session", sessionId: sid } : { kind: "none" };
}

/** 翻译函数的形状（i18n.ts t）；纯逻辑默认只做占位替换 */
type Tr = (k: string, ...a: Array<string | number>) => string;
const fill: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));
export type { WorkColumn };
