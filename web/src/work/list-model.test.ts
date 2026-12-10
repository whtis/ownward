// 收件箱的分组与过滤：分错了会悄悄吞掉一件事（肉眼看不出），所以有不变量盯着。
// W6：按状态四桶 / 按项目、家族代表条与 ×n、默认选中（DESIGN §11.1）、已完成折叠、字形、相对时间、手机胶囊的一键放行判定。
import { describe, expect, test } from "bun:test";
import type { DecisionView, DevRecentItem, WorkItem } from "../types.ts";
import {
  availableViews, bucketOf, capsuleFor, needsYouWork, clipTitle, composeTarget, defaultSelection, defaultView, diffstatOf, DONE_SHOWN, familyMembers, glyphOf, groupByProject,
  groupByStatus, groupItems, headlineOf, itemStatus, matchesQuery, mergeAll, needsYouCount, NO_PROJECT, recentAsItem, recentClosed, relAge, roleColor, ROLE_PALETTE,
  rowsOf, rowStatus, unseenDone, listReps, type WorkItemX,
} from "./list-model.ts";
import { sidebarGroups } from "./sidebar-groups-model.ts";

const item = (id: string, column: WorkItem["column"], o: Partial<WorkItemX> = {}): WorkItemX => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "api-gateway Owner", project: "api-gateway" }, column, reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: 1000, links: { sessionId: id }, seen: false, fresh: false, acts: [], ...o,
});
const row = (id: string, o: Partial<DevRecentItem> = {}): DevRecentItem => ({
  id, project: "p", title: "Model title", askTitle: `原话 ${id}`, providerId: "claude", status: "exited", exitCode: 0, uncertain: false,
  runnerState: { pending: [], turn: "idle" }, startedAt: "2026-11-01T00:00:00Z", lastAt: 500, msgs: 3, last: "答完了", ...o,
});
const F = { query: "", role: "", mode: "inbox" as const };

describe("按状态分组", () => {
  const items = [item("a", "needs-you", { reason: "待批准", pending: 1 }), item("b", "running"), item("c", "done", { fresh: true }), item("d", "done", { seen: true }),
    item("e", "needs-you", { seen: true, reason: "失败" }), item("f", "done", { who: { roleName: "docflow Owner", project: "docflow" }, title: "岗位文档的检查" })];
  test("四桶：需要你 / 在跑 / 待看（done 未 seen）/ 已完成（seen）；每件事恰好出现一次", () => {
    const g = groupItems(items, [], F);
    expect(g.map((x) => x.key)).toEqual(["needs-you", "running", "review", "done"]);
    const all = g.flatMap((x) => x.items.map((i) => i.id)).sort();
    expect(all).toEqual(items.map((i) => i.id).sort());
    expect(g[0]!.items.map((i) => i.id)).toEqual(["a"]);
    expect(g[1]!.items.map((i) => i.id)).toEqual(["b"]);
    expect(g[2]!.items.map((i) => i.id)).toEqual(["c", "f"]);
    expect(g[3]!.items.map((i) => i.id).sort()).toEqual(["d", "e"]);   // 需要你那列「知道了」过的也算收口
    expect(unseenDone(g[2]!)).toEqual(["c", "f"]);
    expect(unseenDone(g[3]!)).toEqual([]);
    expect(bucketOf({ column: "running", seen: true })).toBe("running");
  });
  test("已完成：按时间倒序、只露最近 18 条，count 仍是全部、hidden 是折掉的", () => {
    const many = Array.from({ length: 25 }, (_, i) => item(`d${i}`, "done", { seen: true, lastAt: i }));
    const done = groupByStatus(many, F)[3]!;
    expect(done.items.length).toBe(DONE_SHOWN);
    expect(done.count).toBe(25);
    expect(done.hidden).toBe(7);
    expect(done.items[0]!.id).toBe("d24");
  });
  test("搜索命中标题 / headline / 角色 / 项目（大小写不敏感、空格分词都要中）；角色筛选", () => {
    expect(groupItems(items, [], { ...F, query: "DOCFLOW" })[2]!.items.map((i) => i.id)).toEqual(["f"]);
    expect(groupItems(items, [], { ...F, query: "岗位 检查" })[2]!.items.map((i) => i.id)).toEqual(["f"]);
    expect(groupItems(items, [], { ...F, query: "岗位 不存在" }).every((g) => !g.items.length)).toBe(true);
    expect(groupItems(items, [], { ...F, role: "docflow Owner" }).flatMap((g) => g.items).map((i) => i.id)).toEqual(["f"]);
    expect(matchesQuery(item("x", "done"), "  ")).toBe(true);
    expect(matchesQuery(item("x", "done", { headline: "修排序" }), "排序")).toBe(true);
  });
  test("全部模式：不分组，看板之外的会话补进来，同一会话已有卡（含线程卡）的不重复，按时间倒序", () => {
    const board = [item("t1#1", "done", { kind: "thread", links: { sessionId: "t1", threadIndex: 1 }, lastAt: 300 }), item("t2", "running", { lastAt: 900 })];
    const recent = [row("t1"), row("t2"), row("t3", { lastAt: 600 })];
    const [g] = groupItems(board, recent, { ...F, mode: "all" });
    expect(g!.key).toBe("all");
    expect(g!.items.map((i) => i.id)).toEqual(["t2", "t3", "t1#1"]);
    expect(mergeAll(board, recent).length).toBe(3);
  });
});

describe("需要你的老化（W8 A2；判列在服务端，这里只认 failed / aged 字段，不猜 reason）", () => {
  test("降到待看的失败（done 列、failed、aged=failure）：✕ 危险色 + 危险色原因；主助手「没办成」同样（H1）；不被「全部标为看过」一键清掉（M4）", () => {
    const old = item("f", "done", { reason: "失败", failed: true, aged: "failure", acts: ["open", "seen"], conclusion: "跑了一半" });
    const ask = item("as:1", "done", { kind: "ask", reason: "没办成", failed: true, aged: "failure", acts: ["assistant", "seen"] });
    for (const it of [old, ask]) {
      expect(bucketOf(it)).toBe("review");
      expect(glyphOf(it)).toEqual({ glyph: "x", tone: "danger" });
      expect(rowStatus(it).tone).toBe("bad");
    }
    expect(rowStatus(ask)).toEqual({ tone: "bad", text: "没办成" });
    expect(glyphOf(item("n", "needs-you", { kind: "ask", reason: "出错了", failed: true }))).toEqual({ glyph: "x", tone: "danger" });
    expect(glyphOf(item("c", "done", { reason: "失败" }))).toEqual({ glyph: "open", tone: "primary" });   // 没有 failed 字段就不猜
    const g = groupItems([old, ask, item("c", "done")], [], F);
    expect(unseenDone(g.find((x) => x.key === "review")!)).toEqual(["c"]);
    expect(needsYouCount([old, ask])).toBe(0);
  });
  test("PR：全量不计入需要你件数；aged=pr 没看过 =「PR」组（默认收起、空了不画、⑂ tertiary）；点过不再提醒 = 已完成", () => {
    const fresh = item("pr:o/r#1", "needs-you", { kind: "pr", reason: "我的 PR：有冲突", lastAt: 9000 });
    const stale = item("pr:o/r#2", "done", { kind: "pr", reason: "我的 PR：有冲突", lastAt: 100, aged: "pr" });
    const stale2 = item("pr:o/r#3", "done", { kind: "pr", reason: "请你 Review · DeeWooo", lastAt: 200, aged: "pr" });
    const gone = item("pr:o/r#4", "done", { kind: "pr", reason: "我的 PR：CI 没过", seen: true });
    const g = groupItems([fresh, stale, stale2, gone], [], F);
    expect(g.map((x) => [x.key, x.items.map((i) => i.id)])).toEqual([
      ["needs-you", ["pr:o/r#1"]], ["running", []], ["review", []], ["pr", ["pr:o/r#3", "pr:o/r#2"]], ["done", ["pr:o/r#4"]],
    ]);
    expect(glyphOf(stale)).toEqual({ glyph: "fork", tone: "tertiary" });
    expect(glyphOf(fresh)).toEqual({ glyph: "fork", tone: "attention" });
    expect(needsYouCount([fresh, stale, stale2, gone])).toBe(0);
    expect(groupItems([fresh], [], F).map((x) => x.key)).toEqual(["needs-you", "running", "review", "done"]);   // 没有旧 PR：不画空的 PR 组
  });
});

describe("需要你的件数：轨徽标 / 工作页 / 今日页同一个函数（M9）", () => {
  const D = (o: Partial<DecisionView>): DecisionView => ({ id: "d1", taskId: "t1", sessionId: "t1", requestId: "r1", kind: "bash", subject: { brief: "Bash: ls" }, policy: { verdict: "ask" }, state: "pending", requestedAt: "2026-11-04T10:00:00Z", ...o } as DecisionView);
  test("两条 needs-you 共用 sessionId（同一会话的两张卡）只算一件", () => {
    const items = [item("t1#2", "needs-you", { kind: "thread", links: { sessionId: "t1" } }), item("t1", "needs-you", { links: { sessionId: "t1" } }), item("t2", "needs-you")];
    expect(needsYouWork(items).map((w) => w.sid)).toEqual(["t1", "t2"]);
    expect(needsYouCount(items)).toBe(2);
  });
  test("pending Decision 对上看板并进那件事；对不上看板的也算一件；同一会话的几条 Decision 只算一件", () => {
    const items = [item("t1", "needs-you", { pending: 1 }), item("t2", "needs-you")];
    const ds = [D({}), D({ id: "d1b", requestId: "r2", requestedAt: "2026-11-04T10:05:00Z" }), D({ id: "dx", taskId: "gone", sessionId: "gone", requestedAt: "2026-11-04T09:00:00Z" }), D({ id: "done", state: "allowed" as any })];
    const w = needsYouWork(items, ds);
    expect(w.map((x) => [x.sid, x.decision?.id ?? "", x.item?.id ?? ""])).toEqual([["gone", "dx", ""], ["t1", "d1", "t1"], ["t2", "", "t2"]]);
    expect(needsYouCount(items, ds)).toBe(3);
  });
});

describe("按项目分组", () => {
  const items = [
    item("p1", "done", { seen: true, who: { roleName: "Owner", project: "ownward" }, lastAt: 10 }),
    item("p2", "needs-you", { reason: "待批准", pending: 1, who: { roleName: "Owner", project: "ownward" }, lastAt: 5 }),
    item("p3", "running", { who: { roleName: "Owner", project: "api-gateway" }, lastAt: 50 }),
    item("p4", "done", { who: { roleName: "Owner", project: "api-gateway" }, lastAt: 60 }),
    item("as:1", "done", { kind: "ask", who: { roleName: "", project: "" } }),
    item("p6", "done", { who: { roleName: "", project: "" }, lastAt: 1 }),
  ];
  test("每个项目一组；组内 需要你 > 在跑 > 待看 > 已完成 再按时间；组按最要紧的那条排；主助手 / 无项目各一组", () => {
    const g = groupByProject(items, F);
    expect(g.map((x) => x.label)).toEqual(["ownward", "api-gateway", "Ownward 主助手", NO_PROJECT]);
    expect(g[0]!.items.map((i) => i.id)).toEqual(["p2", "p1"]);
    expect(g[1]!.items.map((i) => i.id)).toEqual(["p3", "p4"]);
    expect(g[0]!.key).toBe("project:ownward");
    expect(g[0]!.project).toBe("ownward");
    expect(g.flatMap((x) => x.items).length).toBe(items.length);
    expect(groupItems(items, [], F, "project").map((x) => x.key)).toEqual(g.map((x) => x.key));
  });
});

describe("家族（同原话 24h 内重复派发）", () => {
  const fam = (id: string, latest: boolean, o: Partial<WorkItemX> = {}) => item(id, "done", { family: { key: "k1", count: 3, ids: ["f1", "f2", "f3"], latest }, ...o });
  const items = [fam("f1", true, { lastAt: 30 }), fam("f2", false, { lastAt: 20, seen: true }), fam("f3", false, { lastAt: 10 }), item("solo", "done")];
  test("收件箱只摆代表条（latest），×n 取服务端 count；没有 family 字段的照旧每条自己", () => {
    const g = groupByStatus(items, F);
    const shown = g.flatMap((x) => x.items.map((i) => i.id));
    expect(shown.sort()).toEqual(["f1", "solo"]);
    expect(needsYouCount([fam("n1", true, { column: "needs-you" }), fam("n2", false, { column: "needs-you" })])).toBe(1);
    expect(familyMembers(items, "k1").map((i) => i.id)).toEqual(["f2", "f3"]);
  });
  test("点了 ×n：族内其它条紧跟在代表条下面（sub），没点的不出现", () => {
    const g = groupByStatus(items, F)[2]!;   // 待看：f1 + solo
    expect(rowsOf(g, items, []).map((r) => r.it.id)).toEqual(["f1", "solo"]);
    expect(rowsOf(g, items, ["k1"]).map((r) => `${r.it.id}${r.sub ? "*" : ""}`)).toEqual(["f1", "f2*", "f3*", "solo"]);
  });
});

describe("默认选中与真空态（DESIGN §11）", () => {
  test("第一条需要你；没有就最近一条待看；都没有 null", () => {
    const items = [item("r1", "done", { lastAt: 5 }), item("n1", "needs-you", { pending: 1 }), item("n2", "needs-you", { pending: 1 }), item("r2", "done", { lastAt: 9 })];
    expect(defaultSelection(items)?.id).toBe("n1");
    expect(defaultSelection(items.filter((x) => x.column === "done"))?.id).toBe("r2");
    expect(defaultSelection([item("x", "running"), item("y", "done", { seen: true })])).toBeNull();
    // 家族成员不当默认：代表条才算
    expect(defaultSelection([item("m", "needs-you", { pending: 1, family: { key: "k", count: 2, ids: ["m", "n"], latest: false } }), item("n", "done", { lastAt: 1 })])?.id).toBe("n");
    // 带着角色筛选进来（今日页点项目）：只在筛过的里面挑
    expect(defaultSelection(items, { query: "", role: "docflow Owner" })).toBeNull();
    expect(defaultSelection([...items, item("z", "done", { who: { roleName: "docflow Owner", project: "docflow" } })], { query: "", role: "docflow Owner" })?.id).toBe("z");
  });
  test("最近 3 条已收口：done 的按时间倒序", () => {
    const items = Array.from({ length: 5 }, (_, i) => item(`c${i}`, "done", { lastAt: i, seen: i % 2 === 0 }));
    expect(recentClosed(items).map((i) => i.id)).toEqual(["c4", "c3", "c2"]);
  });
});

test("recentAsItem：按 runnerState 判列，标题用人的原话", () => {
  expect(recentAsItem(row("r")).column).toBe("done");
  expect(recentAsItem(row("r")).title).toBe("原话 r");
  expect(recentAsItem(row("r", { runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }))).toMatchObject({ column: "needs-you", reason: "待批准", pending: 1 });
  expect(recentAsItem(row("r", { runnerState: { pending: [], turn: "running" } })).column).toBe("running");
  // 评审 L3：退出码 / uncertain 不在前端判列——判不出就是「—」，不说失败也不说有结论
  expect(recentAsItem(row("r", { exitCode: 1, status: "exited" })).reason).toBe("");
  expect(itemStatus(recentAsItem(row("r", { exitCode: 1, status: "exited", uncertain: true })))).toEqual({ tone: "done", text: "—" });
  expect(itemStatus(recentAsItem(row("r")))).toEqual({ tone: "done", text: "—" });
  expect(itemStatus(recentAsItem(row("r", { runnerState: { pending: [], turn: "running" } }))).tone).toBe("run");
  expect(itemStatus(recentAsItem(row("r", { runnerState: { pending: [{ toolName: "AskUserQuestion" }], turn: "idle" } })))).toMatchObject({ tone: "wait", text: "待答复" });
  expect(recentAsItem(row("r")).unjudged).toBe(true);
  expect(defaultView(recentAsItem(row("r")))).toBe("chat");
  expect(recentAsItem(row("r", { last: "我：好的" })).conclusion).toBe("");
});

test("roleColor：与旧 web convRoleColor 的兜底哈希一致（同一个角色两个前端一个颜色）", () => {
  let h = 0;
  for (const ch of "api-gateway Owner") h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  expect(roleColor("api-gateway Owner")).toBe(ROLE_PALETTE[h % ROLE_PALETTE.length]);
  expect(roleColor("", "proj")).toBe(roleColor("proj"));
});

test("itemStatus：等你说为什么、在跑说到哪、有结论给结论", () => {
  expect(itemStatus(item("a", "needs-you", { reason: "待批准", pending: 3 }))).toEqual({ tone: "wait", text: "待批准", count: 3 });
  expect(itemStatus(item("a", "needs-you", { reason: "失败" })).tone).toBe("bad");
  expect(itemStatus(item("a", "running", { nodes: [{ label: "判断", state: "done" }, { label: "实现", state: "running", model: "opus" }, { label: "自测", state: "pending" }] })).text).toBe("实现 · opus");
  expect(itemStatus(item("a", "running")).text).toBe("在办");
  expect(itemStatus(item("a", "done", { conclusion: "改好了" }))).toEqual({ tone: "done", text: "改好了" });
});

describe("字形与第二行（DESIGN §5 / §1.5）", () => {
  test("◐ 等你批准、◆ 拍板、⑂ PR、● 在跑、○ 待看、✓ 已完成、✕ 失败", () => {
    expect(glyphOf(item("a", "needs-you", { pending: 1 }))).toEqual({ glyph: "half", tone: "attention" });
    expect(glyphOf(item("a", "needs-you", { reason: "待上线" }))).toEqual({ glyph: "diamond", tone: "attention" });
    expect(glyphOf(item("pr:x#1", "needs-you", { kind: "pr", reason: "有冲突" }))).toEqual({ glyph: "fork", tone: "attention" });
    expect(glyphOf(item("a", "running"))).toEqual({ glyph: "dot", tone: "accent" });
    expect(glyphOf(item("a", "done"))).toEqual({ glyph: "open", tone: "primary" });
    expect(glyphOf(item("a", "done", { seen: true }))).toEqual({ glyph: "check", tone: "tertiary" });
    expect(glyphOf(item("a", "needs-you", { reason: "失败：cwd 不存在" }))).toEqual({ glyph: "x", tone: "danger" });
  });
  test("状态文字：需要你暖色（优先 Decision 那句）、失败危险色、其余 tertiary；都截到 28 字", () => {
    expect(rowStatus(item("a", "needs-you", { reason: "待批准", pending: 1 }), "需要你批准 Bash: bun test")).toEqual({ tone: "wait", text: "需要你批准 Bash: bun test" });
    expect(rowStatus(item("a", "needs-you", { reason: "失败：cwd 不存在" }))).toEqual({ tone: "bad", text: "失败：cwd 不存在" });
    expect(rowStatus(item("a", "running")).tone).toBe("run");
    expect(rowStatus(item("a", "done", { conclusion: "一".repeat(40) })).text).toBe(`${"一".repeat(28)}…`);
  });
  test("标题：headline 优先，没有就原话前 24 字；diffstat 服务端给了才有", () => {
    expect(headlineOf({ headline: " 修派发弹窗最近目录排序 ", title: "原话" })).toBe("修派发弹窗最近目录排序");
    expect(headlineOf({ title: "一".repeat(30) })).toBe(`${"一".repeat(24)}…`);
    expect(clipTitle("a  b\n c", 10)).toBe("a b c");
    // A1：和服务端同一套截法——不劈开标识符、不拆括号 / 反引号（生产原话）
    expect(clipTitle("在 app/erp 下运行 `ENV=local go test ./biz/helper/...`，告诉我通过没有", 28)).toBe("在 app/erp 下运行…");
    expect(clipTitle("之前算过 9 月线上 audio_record_entity 转写的消耗", 24)).toBe("之前算过 9 月线上…");
    expect(clipTitle("Enhance error handling in LLMClient by including response body in err…", 28)).toBe("Enhance error handling in LLMClient by…");
    expect(diffstatOf({})).toBeNull();
    expect(diffstatOf({ diffstat: { add: 0, del: 0 } })).toBeNull();
    expect(diffstatOf({ diffstat: { add: 8, del: 2 } })).toEqual({ add: 8, del: 2 });
  });
  test("相对时间：< 1 分钟刚刚、< 24h 相对、再往后空串（调用方画 MM-DD HH:mm）", () => {
    const now = 1_700_000_000_000;
    expect(relAge(now - 30_000, now)).toBe("刚刚");
    expect(relAge(now - 26 * 60_000, now)).toBe("26 分钟");
    expect(relAge(now - 3 * 3600_000 - 10, now)).toBe("3 小时");
    expect(relAge(now - 26 * 3600_000, now)).toBe("");
    expect(relAge(0, now)).toBe("");
  });
});

describe("手机胶囊（DESIGN §7 / §9.7）", () => {
  const d = (id: string, o: Partial<DecisionView> & Record<string, unknown> = {}): DecisionView => ({
    id, taskId: "t1", sessionId: "t1", requestId: id, kind: "bash", subject: { toolName: "Bash", command: "bun test", brief: "Bash: bun test" },
    policy: { verdict: "ask", why: "跑测试" }, state: "pending", requestedAt: "2026-11-04T00:00:00Z", ...o,
  });
  test("取最早的一条待处理；策略判问且非高危才一键放行；拿不到风险信息、高危、提问、策略没判问都只给「看」", () => {
    expect(capsuleFor([])).toBeNull();
    expect(capsuleFor([d("b", { requestedAt: "2026-11-04T00:01:00Z", rememberLimit: "any" }), d("a", { rememberLimit: "any" })])?.d.id).toBe("a");
    // W8 E 线实撞：推受保护分支 rememberLimit=any 但服务端 risky=true（风险键表）——桌面标高危，胶囊条就不能给一键
    expect(capsuleFor([d("r", { rememberLimit: "any", risky: true })])?.oneTap).toBe(false);
    expect(capsuleFor([d("s", { rememberLimit: "any", risky: false })])?.oneTap).toBe(true);
    expect(capsuleFor([d("x", { rememberLimit: "any" })])?.oneTap).toBe(true);
    expect(capsuleFor([d("x")])?.oneTap).toBe(false);                                   // 没带 rememberLimit / risk：不猜
    expect(capsuleFor([d("x", { rememberLimit: "session" })])?.oneTap).toBe(false);     // 高危
    expect(capsuleFor([d("x", { risky: true })])?.oneTap).toBe(false);
    expect(capsuleFor([d("x", { rememberLimit: "any", policy: null })])?.oneTap).toBe(false);
    expect(capsuleFor([d("x", { rememberLimit: "any", kind: "question" })])?.oneTap).toBe(false);
    expect(capsuleFor([d("x", { rememberLimit: "any", kind: "signoff" })])?.oneTap).toBe(false);
    expect(capsuleFor([d("x", { state: "decided" })])).toBeNull();
    expect(capsuleFor([d("x", { rememberLimit: "none" })])?.oneTap).toBe(false);        // always-ask 档的高危 / 归纳不出键：不一键放行
    expect(capsuleFor([d("x", { rememberLimit: "any" })], false)?.oneTap).toBe(false); // approval.mobileQuickAllow = false：只给「看」
    expect(capsuleFor([d("x", { rememberLimit: "any" })], true)?.oneTap).toBe(true);
  });
});

test("默认视图与输入对象：等你 / 在跑 → 对话，有结论 → 结论；ask 发主助手，PR 没输入框", () => {
  expect(defaultView(item("a", "needs-you"))).toBe("chat");
  expect(defaultView(item("a", "running"))).toBe("chat");
  expect(defaultView(item("a", "done"))).toBe("conclusion");
  expect(defaultView(item("as:1", "needs-you", { kind: "ask" }))).toBe("conclusion");
  expect(availableViews(item("pr:x#1", "needs-you", { kind: "pr" }))).toEqual(["conclusion"]);
  expect(composeTarget(item("t#2", "done", { kind: "thread", links: { sessionId: "t", threadIndex: 2 } }))).toEqual({ kind: "session", sessionId: "t" });
  expect(composeTarget(item("as:1", "needs-you", { kind: "ask", links: { sessionId: "" } }))).toEqual({ kind: "assistant" });
  expect(composeTarget(item("pr:x#1", "needs-you", { kind: "pr" }))).toEqual({ kind: "none" });
  expect(composeTarget(null)).toEqual({ kind: "none" });
});


describe("Work sidebar", () => {
  test("puts needs-you before running and keeps older work in an actionable bucket beside the latest dispatch", () => {
    const family = { key: "repeated", count: 2, ids: ["earlier", "latest"] };
    const running = item("earlier", "running", { family: { ...family, latest: false } });
    const done = item("latest", "done", { seen: true, family: { ...family, latest: true } });
    const groups = sidebarGroups([done, running], null);
    expect(groups.map((g) => g.key)).toEqual(["needs-you", "running", "review", "done"]);
    expect(groups[1]?.items.map((it) => it.id)).toEqual(["earlier"]);
    expect(groups[3]?.items.map((it) => it.id)).toEqual(["latest"]);
  });
  test("keeps each waiting decision in the sidebar and finds older family members by ID in the library", () => {
    const family = { key: "approval", count: 2, ids: ["older#2", "latest#1"] };
    const older = item("older#2", "needs-you", { pending: 1, lastAt: 1000, family: { ...family, latest: false } });
    const latest = item("latest#1", "needs-you", { pending: 1, lastAt: 2000, family: { ...family, latest: true } });
    const items = [latest, older];
    // Tier 0 硬阻塞按等待最久升序：older#2（更早）排在 latest#1 前面
    expect(sidebarGroups(items, null).find((g) => g.key === "needs-you")?.items.map((it) => it.id)).toEqual(["older#2", "latest#1"]);
    expect(groupByStatus(items, { ...F, query: older.id })[0]?.items.map((it) => it.id)).toEqual([older.id]);
  });
  test("keeps parent-child hierarchy intact in needs-you when a collaborator needs input and mounts all children under root", () => {
    const root = item("root", "running");
    const collaboration = { rootTaskId: root.id, total: 3, running: 1, needsAttention: 1, reported: 0 };
    const child = item("waiting#1", "needs-you", { pending: 1, collaboration });
    const running = item("working#1", "running", { collaboration });
    const groups = sidebarGroups([root, child, running], null);
    expect(groups[0]?.items.map((it) => it.id)).toEqual([root.id]);
    expect(groups[0]?.childrenByRoot?.[root.id]?.map((it) => it.id)).toEqual([child.id, running.id]);
    expect(groups[0]?.count).toBe(1);
    expect(groups[1]?.items).toEqual([]);
    const selectedGroups = sidebarGroups([root, child, running], running);
    expect(selectedGroups[0]?.items.map((it) => it.id)).toEqual([root.id]);
    expect(selectedGroups[0]?.childrenByRoot?.[root.id]?.map((it) => it.id)).toEqual([child.id, running.id]);
  });
  test("renders top pinned group with strict deduplication and nests waiting child under parent in needs-you", () => {
    const collab = { rootTaskId: "p-root", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done" as const, ownFailed: false };
    const pRoot = item("p-root", "needs-you", { pending: 0, reason: "协作有 1 项需关注", seen: false, collaboration: collab, lastAt: 5000 });
    const cWait = item("c-wait", "needs-you", { pending: 1, reason: "待批准", collaboration: collab, lastAt: 4000 });
    const pinnedTask = item("pin-run", "running", { lastAt: 3000 });
    const groups = sidebarGroups([pRoot, cWait, pinnedTask], null, [
      { kind: "task", ref: "pin-run", title: "置顶运行中", pinnedAt: 9000 },
      { kind: "task", ref: "old-pin", title: "3天前置顶", project: "internal", pinnedAt: 8000 },
    ]);
    expect(groups.map((g) => g.key)).toEqual(["pinned", "needs-you", "running", "review", "done"]);
    expect(groups[0]?.items.map((it) => it.id)).toEqual(["pin-run", "old-pin"]);
    expect(groups[1]?.items.map((it) => it.id)).toEqual(["p-root"]);
    expect(groups[1]?.childrenByRoot?.["p-root"]?.map((it) => it.id)).toEqual(["c-wait"]);
    expect(groups[1]?.count).toBe(1);
    expect(groups[2]?.items).toEqual([]);
    expect(groups[3]?.items).toEqual([]);
  });
  test("reveals an exact selected family member beyond the completed display cap", () => {
    const latest = item("main", "done", { seen: true, family: { key: "history", latest: true, count: 2, ids: ["main", "main#1"] } });
    const selected = item("main#1", "done", { seen: true, lastAt: 1, family: { ...latest.family!, latest: false } });
    const other = Array.from({ length: DONE_SHOWN }, (_, i) => item(`d${i}`, "done", { seen: true }));
    const done = sidebarGroups([...other, latest, selected], selected).find((g) => g.key === "done");
    expect(done?.items.at(-1)?.id).toBe("main#1");
    expect(done?.hidden).toBe(1);
  });
  test("filters human vs automated vs room items consistently across status and project group modes", () => {
    const human = item("h1", "done", { seen: false });
    const auto = item("a1", "done", { seen: false, automated: true });
    const room = item("room:rm-1", "running", {
      seen: false,
      room: { id: "rm-1", stage: "dev", status: "running", activeSeat: "dev", participantCount: 1, autoHops: 0, maxAutoHops: 6 },
    });
    const items = [human, auto, room];
    for (const mode of ["status", "project"] as const) {
      const onlyHuman = groupItems(items, [], { ...F, source: "human" }, mode).flatMap((g) => g.items.map((x) => x.id));
      const onlyAuto = groupItems(items, [], { ...F, source: "auto" }, mode).flatMap((g) => g.items.map((x) => x.id));
      const onlyRoom = groupItems(items, [], { ...F, source: "room" }, mode).flatMap((g) => g.items.map((x) => x.id));
      const all = groupItems(items, [], { ...F, source: "" }, mode).flatMap((g) => g.items.map((x) => x.id));
      expect(onlyHuman).toEqual(["room:rm-1", "h1"]);
      expect(onlyAuto).toEqual(["a1"]);
      expect(onlyRoom).toEqual(["room:rm-1"]);
      expect(all).toEqual(["room:rm-1", "h1", "a1"]);
    }
    expect(matchesQuery(room, "协作室")).toBe(true);
    expect(matchesQuery(human, "协作室")).toBe(false);
  });
});
