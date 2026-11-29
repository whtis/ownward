import { describe, expect, test } from "bun:test";
import type { CcSessionMeta, DevRecentItem, WorkItem } from "../types.ts";
import { ALL_ONLY, CONV_GROUP, allRows, capObserved, externalSessions, filterRows, foldObserved, groupByProject, groupByRole, hideDismissed, NO_PROJECT, OBSERVE_CAP, type AllRow } from "./all-model.ts";

const NOW = 1_800_000_000_000;
const card = (id: string, roleName: string, lastAt: number, o: Partial<WorkItem> = {}): WorkItem => ({ id, kind: "task", title: `卡 ${id}`, who: { roleName, project: "p" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "好了", lastAt, links: { sessionId: id }, seen: true, fresh: false, acts: [], ...o });
const rec = (id: string, roleName: string, lastAt: number): DevRecentItem => ({ id, project: "p", title: `会话 ${id}`, askTitle: "", roleName, providerId: "claude", status: "exited", exitCode: 0, uncertain: false, runnerState: { pending: [], turn: "" }, startedAt: "", lastAt, msgs: 2, last: "x" });
const cc = (id: string, mtime: number, o: Partial<CcSessionMeta> = {}): CcSessionMeta => ({ id, cwd: "/ws/x", project: "x", title: `cc ${id}`, mtime, active: false, ...o });

const INPUT = {
  items: [card("t1", "ERP", NOW - 10), card("t2", "voice-bot Owner", NOW - 50, { column: "running" })],
  recent: [rec("t1", "ERP", NOW - 10), rec("r3", "ERP", NOW - 30)],
  archived: [rec("old1", "voice-bot Owner", NOW - 1000), rec("t1", "ERP", NOW - 10)],
  cc: [cc("h/aaa", NOW - 5, { active: true }), cc("h/bbb", NOW - 40, { firstUser: "修复登录页  闪退" }), cc("h/ccc", NOW - 60), cc("h/aaa", NOW - 5), cc("cdx:home:x", NOW - 70, { kind: "codex" })],
  tasks: [{ task: "修复登录页 闪退", ccSessionId: "" }, { task: "x", ccSessionId: "ccc" }],
  assistant: { messages: [{ id: "u1", role: "user" as const, text: "给客户列表加分页", ts: new Date(NOW - 1).toISOString() }], busy: ["u1"] },
};

describe("「全部」模式", () => {
  test("看板 + 没上看板的会话 + 已归档 + 外部旁观 + 主助手一行，一样都不少、不重", () => {
    const rows = allRows(INPUT);
    expect(rows.map((r) => r.key)).toEqual(["assistant", "cc:h/aaa", "t1", "r3", "t2", "cc:cdx:home:x", "old1"]);
    expect(rows.find((r) => r.key === "old1")).toMatchObject({ kind: "archived", tag: "已归档", restoreId: "old1", tone: "" });
    expect(rows.find((r) => r.key === "cc:cdx:home:x")?.tag).toBe("旁观 · codex");
    expect(rows.find((r) => r.key === "cc:h/aaa")).toMatchObject({ tone: "run", live: true });
    expect(rows[0]).toMatchObject({ kind: "assistant", tone: "run", status: "正在安排", title: "给客户列表加分页" });
  });

  test("外部会话去重：terminal 认领过的、首条消息就是某个任务原文的、重复 id 的都不列", () => {
    expect(externalSessions(INPUT.cc, INPUT.tasks).map((s) => s.id)).toEqual(["h/aaa", "cdx:home:x"]);
    const withAgy = externalSessions([
      cc("agy:conv-1", NOW - 10, { kind: "agy" }),
      cc("agy:conv-claimed", NOW - 20, { kind: "agy" }),
    ], [{ task: "other", ccSessionId: "conv-claimed" }]);
    expect(withAgy.map((s) => s.id)).toEqual(["agy:conv-1"]);
    const agyRow = allRows({ ...INPUT, cc: [cc("agy:conv-1", NOW - 10, { kind: "agy" })], tasks: [] }).find((r) => r.key === "cc:agy:conv-1");
    expect(agyRow?.tag).toBe("旁观 · agy");
  });

  test("搜索与角色筛选；按角色收组：主助手在前，其余按最近动静", () => {
    const rows = allRows(INPUT);
    expect(filterRows(rows, { query: "", role: "ERP" }).map((r) => r.key)).toEqual(["t1", "r3"]);
    expect(filterRows(rows, { query: "已归档", role: "" }).map((r) => r.key)).toEqual(["old1"]);
    const g = groupByRole(rows);
    expect(g.map((b) => b.who)).toEqual([CONV_GROUP, "x", "ERP", "voice-bot Owner"]);
    expect(g[0].rows.map((r) => r.key)).toEqual(["assistant"]);
    expect(g.find((b) => b.who === "voice-bot Owner")).toMatchObject({ running: 1 });
    expect(g.find((b) => b.who === "ERP")!.rows.map((r) => r.key)).toEqual(["t1", "r3"]);
  });

  test("只在「全部」里有行的地址", () => {
    expect([ALL_ONLY("assistant"), ALL_ONLY("cc:h/a"), ALL_ONLY("t1"), ALL_ONLY("as:u1"), ALL_ONLY(null)]).toEqual([true, true, false, false, false]);
  });

  // fix2 工作区
  test("按项目收组：「对话」组在前，没有项目的（旁观以外）收在「（无项目）」", () => {
    const g = groupByProject(allRows(INPUT));
    expect(g.map((b) => b.who)).toEqual([CONV_GROUP, "x", "p"]);
    expect(g.find((b) => b.who === "p")!.rows.map((r) => r.key)).toEqual(["t1", "r3", "t2", "old1"]);
  });

  test("隐藏项目：组内最新动静不比隐藏时刻新就整组不显示；有新活动自动回来；主助手不受影响", () => {
    const rows = allRows(INPUT);
    const hid = hideDismissed(rows, { p: NOW });
    expect(hid.hidden).toEqual(["p"]);
    expect(hid.rows.some((r) => r.project === "p")).toBe(false);
    expect(hid.rows[0].key).toBe("assistant");
    // 隐藏之后 p 里又有了动静（t1 比隐藏时刻新）→ 回来
    expect(hideDismissed(rows, { p: NOW - 20 }).hidden).toEqual([]);
    expect(hideDismissed(rows, {}).rows).toBe(rows);
  });

  // W8-F1 旁观行折叠
  const many = (n: number, o: (i: number) => Partial<CcSessionMeta> = () => ({})) => Array.from({ length: n }, (_, i) => cc(`m/${i}`, NOW - 100 - i, o(i)));
  const withCc = (list: CcSessionMeta[]) => allRows({ ...INPUT, cc: list, tasks: [] });

  test("折叠：非 live 的旁观行收进 folded，Ownward 自己的事（工作项、主助手、随便问、已归档）照旧内联，顺序不变", () => {
    const rows = allRows(INPUT);
    const { inline, folded } = foldObserved(rows);
    expect(inline.map((r) => r.key)).toEqual(["assistant", "t1", "r3", "t2", "old1"]);
    expect(folded.map((r) => r.key)).toEqual(["cc:h/aaa", "cc:cdx:home:x"]);
    expect([...inline, ...folded].length).toBe(rows.length);   // 一条不丢
  });

  test("置顶的旁观行照旧内联不折", () => {
    const rows = allRows(INPUT);
    const { inline, folded } = foldObserved(rows, { pinned: (r) => r.key === "cc:cdx:home:x" });
    expect(inline.some((r) => r.key === "cc:cdx:home:x")).toBe(true);
    expect(folded.map((r) => r.key)).toEqual(["cc:h/aaa"]);   // 没置顶的（哪怕在写入）照折
  });

  test("搜索穿透：有搜索词时不折，折叠里的也能搜到", () => {
    const rows = filterRows(allRows(INPUT), { query: "codex", role: "" });
    expect(rows.map((r) => r.key)).toEqual(["cc:cdx:home:x"]);
    const { inline, folded } = foldObserved(rows, { query: "codex" });
    expect(inline.map((r) => r.key)).toEqual(["cc:cdx:home:x"]);
    expect(folded).toEqual([]);
    expect(foldObserved(allRows(INPUT), { query: "  " }).folded.length).toBe(2);   // 空白不算搜索
  });

  test("上限：旁观行只留最新的 20 条，更早的不进列表；工作项不受影响", () => {
    const rows = withCc(many(30));
    const r = capObserved(rows);
    expect(r.dropped).toBe(10);
    const ccKeys = r.rows.filter((x) => x.kind === "cc").map((x) => x.key);
    expect(ccKeys.length).toBe(OBSERVE_CAP);
    expect(ccKeys).toContain("cc:m/0");
    expect(ccKeys).not.toContain("cc:m/20");
    expect(r.rows.filter((x) => x.kind !== "cc").length).toBe(rows.filter((x) => x.kind !== "cc").length);
    // 没超上限：原样返回、dropped=0
    const few = withCc(many(5));
    expect(capObserved(few)).toEqual({ rows: few, dropped: 0 });
  });

  test("上限不挤掉置顶的、正在写入的、选中的旁观行", () => {
    const rows = withCc(many(30, (i) => (i === 29 ? { active: true } : {})));
    const keep = (r: AllRow) => r.key === "cc:m/25" || r.key === "cc:m/27";
    const r = capObserved(rows, keep);
    const ccKeys = r.rows.filter((x) => x.kind === "cc").map((x) => x.key);
    expect(ccKeys).toContain("cc:m/25");
    expect(ccKeys).toContain("cc:m/27");
    expect(ccKeys).toContain("cc:m/29");   // live
    expect(ccKeys.length).toBe(OBSERVE_CAP);   // 总数仍是 20：保留的占了名额，最旧的普通行让出来
    expect(ccKeys).not.toContain("cc:m/19");
  });

  test("分组视图：每组里非 live 的旁观行同样能折到组末", () => {
    const g = groupByRole(withCc([cc("x/1", NOW - 3, { project: "p" }), cc("x/2", NOW - 4, { project: "p", active: true })]));
    // cc 行按项目归组（who = project），这里和 p 的工作项不同组：p 组是 ERP / voice-bot Owner
    const px = g.find((b) => b.who === "p")!;
    const { inline, folded } = foldObserved(px.rows);
    expect(inline).toEqual([]);
    expect(folded.map((r) => r.key)).toEqual(["cc:x/1", "cc:x/2"]);
    const proj = groupByProject(withCc([cc("x/1", NOW - 3, { project: "p" })])).find((b) => b.who === "p")!;
    const f = foldObserved(proj.rows);
    expect(f.folded.map((r) => r.key)).toEqual(["cc:x/1"]);
    expect(f.inline[0].kind).not.toBe("cc");
  });

  test("主助手没派出去的话（as: 的 ask 卡）折进主助手那一行，不再一句一行；等你回答时标 wait", () => {
    const ask = (id: string, lastAt: number, column: WorkItem["column"]): WorkItem => card(id, "Ownward", lastAt, { kind: "ask", column });
    const rows = allRows({ ...INPUT, items: [...INPUT.items, ask("as:a", NOW - 7, "done"), ask("as:b", NOW - 3, "needs-you")] });
    expect(rows.some((r) => r.key.startsWith("as:"))).toBe(false);
    expect(rows[0]).toMatchObject({ kind: "assistant", tone: "wait", status: "等你回答", lastAt: NOW - 1 });
    expect(rows.length).toBe(allRows(INPUT).length);
  });
});
