// 地址形状（drawer / turn 是 W1a 加的；W6 取消 view 三页签、面板四页 + drawer=off）与跳转合并规则：每一步都进历史，刷新能回到原处。
import { describe, expect, test } from "bun:test";
import { fromList, mergeRoute, nextWhence, parseRoute, placeOf, readWhence, resolveDrawer, routeToPathname, routeToSearch, routeToUrl, sameRoute } from "./route.ts";

describe("drawer / turn", () => {
  test("只跟着 item；turn 只在面板过程页开着时有意义", () => {
    expect(parseRoute("?tab=work&drawer=task")).toMatchObject({ drawer: null, turn: null });
    expect(parseRoute("?tab=work&item=a&drawer=task&turn=3")).toMatchObject({ drawer: "task", turn: null });
    expect(parseRoute("?tab=work&item=a&drawer=process&turn=3")).toMatchObject({ drawer: "process", turn: 3 });
    expect(parseRoute("?tab=work&item=a&drawer=nope&turn=-1")).toMatchObject({ drawer: null, turn: null });
    expect(parseRoute("?tab=work&item=a&drawer=changes")).toMatchObject({ drawer: "changes" });
    expect(parseRoute("?tab=work&item=a&drawer=checks")).toMatchObject({ drawer: null });
  });
  test("序列化往返稳定；地址里不再写 view", () => {
    const r = parseRoute("?turn=4&drawer=process&view=chat&item=t%231&tab=work");
    expect(routeToSearch(r)).toBe("?tab=work&item=t%231&drawer=process&turn=4");
    expect(parseRoute(routeToSearch(r))).toEqual(r);
    expect(r.view).toBeNull();
  });
});

describe("W6：旧 view 三页签 → 面板", () => {
  test("view=process 映射成 drawer=process（turn 跟着）；conclusion / chat 忽略", () => {
    expect(parseRoute("?tab=work&item=a&view=process&turn=12")).toMatchObject({ view: null, drawer: "process", turn: 12 });
    expect(routeToSearch(parseRoute("?tab=work&item=a&view=process&turn=12"))).toBe("?tab=work&item=a&drawer=process&turn=12");
    expect(parseRoute("?tab=work&item=a&view=chat")).toMatchObject({ view: null, drawer: null, turn: null });
    expect(routeToSearch(parseRoute("?tab=work&item=a&view=conclusion"))).toBe("?tab=work&item=a");
    // 显式给了 drawer 时以 drawer 为准
    expect(parseRoute("?tab=work&item=a&view=process&drawer=task")).toMatchObject({ drawer: "task" });
  });
  test("drawer=repo 是 changes 的别名；approval 不再是面板页，解析到就丢掉", () => {
    expect(parseRoute("?tab=work&item=a&drawer=repo")).toMatchObject({ drawer: "changes" });
    expect(routeToSearch(parseRoute("?tab=work&item=a&drawer=repo"))).toBe("?tab=work&item=a&drawer=changes");
    expect(parseRoute("?tab=work&item=a&drawer=approval")).toMatchObject({ drawer: null });
  });
  test("drawer=off：人关了面板要进地址，刷新不再按默认规则弹开", () => {
    const r = parseRoute("?tab=work&item=a&drawer=off");
    expect(r.drawer).toBe("off");
    expect(routeToSearch(r)).toBe("?tab=work&item=a&drawer=off");
    expect(parseRoute("?tab=work&drawer=off").drawer).toBeNull();   // 没有 item 就没有面板
    expect(parseRoute("?tab=work&item=a&drawer=off&turn=3").turn).toBeNull();
  });
  test("resolveDrawer：没说时 ≥ 1440 开过程页、窄屏关；说了 off 一律关；说了哪页就哪页", () => {
    expect(resolveDrawer(parseRoute("?tab=work&item=a"), true)).toBe("process");
    expect(resolveDrawer(parseRoute("?tab=work&item=a"), false)).toBeNull();
    expect(resolveDrawer(parseRoute("?tab=work&item=a&drawer=off"), true)).toBeNull();
    expect(resolveDrawer(parseRoute("?tab=work&item=a&drawer=task"), false)).toBe("task");
    expect(resolveDrawer(parseRoute("?tab=work&item=a&drawer=checks"), false)).toBeNull();
    expect(resolveDrawer(parseRoute("?tab=work"), true)).toBeNull();
  });
});

describe("设置项定位 field（2026-11-09）", () => {
  test("只在 settings 认；JSON Pointer 形状才收，进地址；换一节就清掉", () => {
    const r = parseRoute("?tab=settings&item=models&field=%2Fdispatch%2Fdefaults%2Fmodel");
    expect(r.field).toBe("/dispatch/defaults/model");
    expect(routeToSearch(r)).toBe("?tab=settings&item=models&field=%2Fdispatch%2Fdefaults%2Fmodel");
    expect(parseRoute("?tab=work&item=a&field=%2Fx").field).toBeNull();
    for (const bad of ["x", "/a b", '/a"]', "/<b>", ""]) expect(parseRoute(`?tab=settings&field=${encodeURIComponent(bad)}`).field).toBeNull();
    expect(mergeRoute(r, { item: "dispatch" }).field).toBeNull();
    expect(mergeRoute(r, { item: "dispatch", field: "/watchdog/enabled" }).field).toBe("/watchdog/enabled");
    expect(mergeRoute(r, { field: "/llm/engine" })).toMatchObject({ item: "models", field: "/llm/engine" });
    expect(sameRoute(r, parseRoute("?tab=settings&item=models"))).toBe(false);
  });
});

describe("mergeRoute", () => {
  const cur = parseRoute("?tab=work&item=a&drawer=process&turn=5");
  test("换一件事：turn 归零，面板开合 / 哪一页跟人走", () => {
    expect(mergeRoute(cur, { item: "b" })).toEqual({ tab: "work", item: "b", view: null, drawer: "process", turn: null, path: null, vet: null, field: null });
    expect(mergeRoute(parseRoute("?tab=work&item=a&drawer=off"), { item: "b" }).drawer).toBe("off");
  });
  test("换 tab：清掉 item 及附属", () => {
    expect(mergeRoute(cur, { tab: "today" })).toEqual({ tab: "today", item: null, view: null, drawer: null, turn: null, path: null, vet: null, field: null });
  });
  test("只改一个字段，其余沿用；关面板后 turn 没有意义", () => {
    expect(mergeRoute(cur, { turn: 9 }).turn).toBe(9);
    expect(mergeRoute(cur, { drawer: "off" })).toMatchObject({ drawer: "off", turn: null });
    expect(mergeRoute(cur, { drawer: "changes" })).toMatchObject({ drawer: "changes", turn: null });
  });
  test("入参里的 view=process 等价于开面板过程页；别的 view 不改地址", () => {
    const plain = parseRoute("?tab=work&item=a");
    expect(mergeRoute(plain, { view: "process", turn: 7 })).toMatchObject({ drawer: "process", turn: 7 });
    expect(mergeRoute(plain, { view: "chat" })).toEqual(plain);
    expect(mergeRoute(plain, { item: "b", view: "conclusion" })).toMatchObject({ item: "b", drawer: null, view: null });
  });
});

describe("W4：笔记 path / 方案论证 vet", () => {
  test("path 只属于 notes，vet 只属于 work；坏值丢掉", () => {
    expect(parseRoute("?tab=notes&path=work%2Finbox%2F2026-11-04.md").path).toBe("work/inbox/2026-11-04.md");
    expect(parseRoute("?tab=notes&path=%2Fa.md").path).toBe("a.md");
    expect(parseRoute("?tab=notes&path=a%2F..%2F..%2Fetc").path).toBeNull();
    expect(parseRoute("?tab=work&path=a.md").path).toBeNull();
    expect(parseRoute("?tab=work&vet=v-20261104-ab").vet).toBe("v-20261104-ab");
    expect(parseRoute("?tab=notes&vet=v1").vet).toBeNull();
    expect(parseRoute("?tab=work&vet=%3Cscript%3E").vet).toBeNull();
  });
  test("往返；换一件事不关 vet，换 tab 清掉", () => {
    const r = parseRoute("?tab=work&item=a&vet=v1");
    expect(routeToSearch(r)).toBe("?tab=work&item=a&vet=v1");
    expect(mergeRoute(r, { item: "b" }).vet).toBe("v1");
    expect(mergeRoute(r, { tab: "notes" }).vet).toBeNull();
    expect(mergeRoute(parseRoute("?tab=notes&path=a.md"), { path: "b.md" }).path).toBe("b.md");
  });
  test("资料库 /library 路由与 /notes 兼容：notes / shares / id 往返稳定", () => {
    expect(parseRoute("", "/library")).toMatchObject({ tab: "notes", path: null });
    expect(parseRoute("", "/notes")).toMatchObject({ tab: "notes", path: null });
    expect(parseRoute("?tab=shares", "/library")).toMatchObject({ tab: "notes", libraryTab: "shares", shareId: null });
    const sh = parseRoute("?tab=shares&id=AbCdEfGhIjKlMnOpQrStUv", "/library");
    expect(sh).toMatchObject({ tab: "notes", libraryTab: "shares", shareId: "AbCdEfGhIjKlMnOpQrStUv" });
    const files = mergeRoute(sh, { libraryTab: "files" });
    expect(routeToUrl(files, "/")).toBe("/library?tab=files");
    expect(files.shareId).toBeUndefined();
    expect(mergeRoute(files, { path: "note.md" }).libraryTab).toBeUndefined();
    expect(routeToSearch(sh)).toBe("?tab=shares&id=AbCdEfGhIjKlMnOpQrStUv");
    expect(routeToPathname(sh, "/")).toBe("/library");
    expect(routeToUrl(sh, "/")).toBe("/library?tab=shares&id=AbCdEfGhIjKlMnOpQrStUv");
    expect(routeToPathname(parseRoute("?tab=work"), "/library")).toBe("/");
    expect(routeToPathname(parseRoute("?tab=today"), "/notes")).toBe("/");
    expect(routeToPathname(sh, "/next")).toBe("/next/library");
    expect(routeToPathname(parseRoute("?tab=work"), "/next/library")).toBe("/next");
    expect(parseRoute("", "/next/library")).toMatchObject({ tab: "notes", path: null });
    expect(mergeRoute(sh, { libraryTab: null }).libraryTab).toBeUndefined();
    expect(mergeRoute(parseRoute("?tab=notes&path=a.md"), { libraryTab: "shares", shareId: "tok123" })).toMatchObject({ tab: "notes", libraryTab: "shares", shareId: "tok123", path: null });
  });
});

describe("adjacentTabs（首屏后预取哪两页的 chunk）", () => {
  test("左轨上的左右邻居，两头只有一个，且旧 sources/portfolio 书签跳进 plugins 子视图", async () => {
    const { adjacentTabs } = await import("./route.ts");
    expect(adjacentTabs("work")).toEqual(["today"]);
    expect(adjacentTabs("roles")).toEqual(["today", "notes"]);
    expect(adjacentTabs("plugins")).toEqual(["notes", "settings"]);
    expect(adjacentTabs("settings")).toEqual(["plugins"]);
    expect(parseRoute("?tab=sources")).toMatchObject({ tab: "plugins", item: "sources" });
    expect(parseRoute("?tab=portfolio")).toMatchObject({ tab: "plugins", item: "portfolio" });
    expect(parseRoute("?tab=insights")).toMatchObject({ tab: "plugins", item: "insights" });
  });
});

describe("W10：来处（Whence，DESIGN §8 回退一条链）", () => {
  const at = (q: string) => parseRoute(q);
  test("换一件事 / 换 tab = 新来处（from = 跳转前的地址，depth 1，via 按来处推）；同一件事里开面板 / 换轮 depth +1；replace 不动", () => {
    const asst = at("?tab=work&item=as%3Au1"), task = at("?tab=work&item=t1");
    expect(nextWhence(asst, task, null, false)).toEqual({ from: asst, depth: 1, via: "主助手" });
    const w = nextWhence(asst, task, null, false)!;
    expect(nextWhence(task, at("?tab=work&item=t1&drawer=process"), w, false)).toEqual({ ...w, depth: 2 });
    expect(nextWhence(task, at("?tab=work&item=t1&drawer=process&turn=3"), { ...w, depth: 2 }, false)).toEqual({ ...w, depth: 3 });
    expect(nextWhence(task, at("?tab=work&item=t2"), w, true)).toBe(w);                         // replace：还是同一条历史
    expect(nextWhence(at("?tab=today"), task, null, false)).toMatchObject({ via: "今日", depth: 1 });
    expect(nextWhence(at("?tab=settings&item=approvals"), task, null, false)!.via).toBe("设置");
    expect(nextWhence(at("?tab=work&item=a"), task, null, false, "全部")!.via).toBe("全部");      // 「全部」列表里点的行
    expect(nextWhence(task, at("?tab=work&item=t1&drawer=off"), null, false)).toBeNull();        // 没来处的同一件事里再 push 还是没有
  });
  test("placeOf：工作页按中间栏画的是哪种页，别的 tab 就是 tab 名", () => {
    for (const [q, name] of [["?tab=work&item=assistant", "主助手"], ["?tab=work&item=as%3Ax", "主助手"], ["?tab=work&item=cc%3A1", "旁观"],
      ["?tab=work&item=roles", "角色"], ["?tab=work&item=role%3Ax", "角色"], ["?tab=work&item=new%3Adir", "新建"], ["?tab=work&item=pr%3Ar%231", "PR"],
      ["?tab=work&item=t1", "收件箱"], ["?tab=work", "收件箱"], ["?tab=today", "今日"], ["?tab=notes", "资料库"], ["?tab=shares", "资料库"], ["?tab=plugins", "插件"], ["?tab=sources", "来源"], ["?tab=portfolio", "资产"], ["?tab=insights", "洞察"]] as const) {
      expect({ q, name: placeOf(at(q)) }).toEqual({ q, name });
    }
  });
  test("fromList：工作页上普通的一件事 / 没选中 = 列表里点的（桌面不算来处）；主助手 / 旁观 / 今日页都算", () => {
    const w = (q: string) => ({ from: at(q), depth: 1, via: "" });
    expect(fromList(w("?tab=work&item=t1"))).toBe(true);
    expect(fromList(w("?tab=work"))).toBe(true);
    expect(fromList(w("?tab=work&item=as%3Au1"))).toBe(false);
    expect(fromList(w("?tab=work&item=cc%3A1"))).toBe(false);
    expect(fromList(w("?tab=today"))).toBe(false);
  });
  test("readWhence：history.state 回放（popstate / 刷新）；形状不对当没有", () => {
    const from = at("?tab=work&item=as%3Au1");
    expect(readWhence({ from, depth: 2, via: "主助手" })).toEqual({ from, depth: 2, via: "主助手" });
    expect(readWhence({ from: { tab: "today", item: null }, depth: 1 })).toEqual({ from: at("?tab=today"), depth: 1, via: "" });   // 旧形状 / 少字段也能读
    expect(readWhence({ from: { tab: "nope" }, depth: 1 })!.from.tab).toBe("work");
    for (const bad of [null, undefined, {}, { from }, { from, depth: 0 }, { from, depth: "1" }, { depth: 1 }, "x", 3]) expect(readWhence(bad)).toBeNull();
  });
});


test("角色工作区的今日与旧工作库书签平滑规范化", () => {
  expect(placeOf(parseRoute("?tab=work&item=assistant-today"))).toBe("今日");
  const lib = parseRoute("?tab=work&item=work-library&drawer=process&turn=3");
  expect(lib).toMatchObject({ tab: "work", item: "assistant", drawer: null, turn: null });
  expect(routeToSearch(lib)).toBe("?tab=work&item=assistant");
  expect(placeOf(lib)).toBe("主助手");
  expect(parseRoute("?tab=work&item=work-library&vet=v1")).toMatchObject({ tab: "work", item: "assistant", vet: "v1" });
});

// Calendar navigation survives reload and browser history without leaking into other tabs.
test("会话看板可深链，清掉排期与总览的定位；进入任务后可回到看板", () => {
  const board = parseRoute("?tab=today&todayView=board&item=old&date=2026-12-01&calendarView=month&draft=log:2026-12-01");
  expect(routeToSearch(board)).toBe("?tab=today&todayView=board");
  expect(mergeRoute(parseRoute("?tab=calendar&item=a&date=2026-12-20"), { todayView: "board" })).toEqual(board);
  expect(routeToSearch(mergeRoute(board, { todayView: null }))).toBe("?tab=today");
  const task = mergeRoute(board, { tab: "work", item: "20261220-child" });
  expect(task.todayView).toBeUndefined();
  expect(nextWhence(board, task, null, false)).toEqual({ from: board, via: "会话看板", depth: 1 });
  expect(parseRoute("?tab=work&todayView=board").todayView).toBeUndefined();
});

test("calendar date, month view and selected occurrence round-trip", () => {
  const r = parseRoute("?tab=calendar&date=2026-11-18&calendarView=month&item=auto-one");
  expect(r).toMatchObject({ tab: "today", todayView: "calendar", date: "2026-11-18", calendarView: "month", item: "auto-one" });
  expect(parseRoute(routeToSearch(r))).toEqual(r);
  expect(mergeRoute(r, { item: "auto-two" }).date).toBe("2026-11-18");
  expect(routeToSearch(r)).toBe("?tab=today&item=auto-one&todayView=calendar&date=2026-11-18&calendarView=month");
  expect(routeToSearch(mergeRoute(r, { todayView: null }))).toBe("?tab=today");
  expect(mergeRoute(r, { tab: "work", item: "task", drawer: "process" })).toMatchObject({ tab: "work", item: "task", drawer: "process" });
  expect(resolveDrawer(parseRoute("?tab=today&todayView=calendar&item=issue&drawer=process&turn=3"), true)).toBeNull();
  expect(resolveDrawer(parseRoute("?tab=roles&item=role-chat:a&drawer=process&turn=3"), true)).toBeNull();
  for (const date of ["2026-02-30", "2026-13-01", "oops"]) expect(parseRoute(`?tab=calendar&date=${date}`).date).toBeNull();
  expect(placeOf(r)).toBe("日历");
  const listR = parseRoute("?tab=today&todayView=calendar&calendarView=list&item=shift:edit:weekly-report");
  expect(listR).toMatchObject({ tab: "today", todayView: "calendar", calendarView: "list", item: "shift:edit:weekly-report" });
  expect(parseRoute(routeToSearch(listR))).toEqual(listR);
});

test("old assistant today bookmarks migrate to the standalone Today page", () => {
  const r = parseRoute("?tab=work&item=assistant-today&drawer=process&turn=3");
  expect(r).toMatchObject({ tab: "today", item: null, drawer: null, turn: null });
  expect(routeToSearch(r)).toBe("?tab=today");
});

test("today report draft deep link round-trips and drops invalid keys", () => {
  const r = parseRoute("?tab=today&draft=work-daily-curator%3A2026-12-03");
  expect(r).toMatchObject({ tab: "today", draft: "work-daily-curator:2026-12-03" });
  expect(parseRoute(routeToSearch(r))).toEqual(r);
  expect(parseRoute("?tab=today&draft=../evil:2026-12-03").draft).toBeUndefined();
  expect(mergeRoute(r, { draft: null }).draft).toBeUndefined();
});

test("legacy session / threadId / roomId deep link params normalize to work item", () => {
  expect(parseRoute("?tab=tasks&session=20261207-ab12")).toMatchObject({ tab: "work", item: "20261207-ab12" });
  expect(parseRoute("?threadId=u-card-7")).toMatchObject({ tab: "work", item: "as:u-card-7" });
  expect(parseRoute("?tab=work&item=assistant&threadId=u-card-8")).toMatchObject({ tab: "work", item: "as:u-card-8" });
  expect(parseRoute("?roomId=rm-99")).toMatchObject({ tab: "work", item: "room:rm-99" });
});
