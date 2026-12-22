// 会话派生索引：库本身（签名跳过 / 重入库替换 / trigram 全文 / schema 升级删库）+ 扫描端到端
//（legacy session.json 与 runner journal 两种来源进同一张表，/api/dev/recent 与 /api/search 只读库）。
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { wrapDecisions } from "./kernel/approval/notice-envelope.ts";
import { isPreviewNoise, SESSION_INDEX_SCHEMA, SessionIndexStore, summarizeMessages } from "./session-index.ts";

const row = (key: string, extra: Partial<Parameters<SessionIndexStore["upsert"]>[0]> = {}) => ({ key, kind: "legacy" as const, sessionId: key, taskId: key, providerId: "claude", signature: "sig-1", source: "", msgs: 0, userMsgs: 0, lastText: "", lastRole: "", lastAt: 0, turn: "", pending: [], ...extra });

describe("SessionIndexStore", () => {
  test("⌘K 按命中时间排序，先过滤接力内部消息和隐藏会话，跨接力及回执重定位须核实原文", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-")), store = new SessionIndexStore(join(root, "sessions.sqlite"));
    try {
      const ts = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, 0, n)).toISOString();
      const m = (n: number) => ({ role: "user" as const, text: `简历_100% 第${n}次`, ts: ts(n) });
      store.upsert(row("a", { taskId: "test", lastAt: 500 }), [m(2), m(1)]);
      store.upsert(row("b", { taskId: "test", lastAt: 400 }), [m(3), { ...m(4), name: "command:secret" }]);
      store.upsert(row("hidden", { lastAt: 999 }), [m(5)]);
      const hits = store.messageMatches("简历_100%", ["test"], 3, ["command:secret"]);
      expect(hits.map((h) => [h.indexKey, h.ord])).toEqual([["b", 0], ["a", 0], ["a", 1]]);
      expect(store.messageMatches("简历_1%", ["test"], 5)).toEqual([]);
      const shown = [m(2), m(1), { role: "system" as const, text: "接力", ts: ts(2) }, m(3)];
      expect(store.locateMessage("test", "b", 0, shown)).toBe(3);
      expect(store.locateMessage("test", "a", 0, shown)).toBe(0);
      expect(store.locateMessage("hidden", "b", 0, shown)).toBe(-1);
      expect(store.locateMessage("test", "b", 0, [...shown, m(3)])).toBe(-1);
      expect(store.locateMessage("test", "b", 0, [{ ...m(3), text: "简历已更新" }])).toBe(-1);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("trigram 全文：中文子串 / 英文大小写不敏感 / 短查询退 LIKE；重入库整体替换；按会话新旧排", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-")), store = new SessionIndexStore(join(root, "index", "sessions.sqlite"));
    try {
      store.upsert(row("legacy:old", { lastAt: 100 }), [{ role: "user", text: "帮我把信息条改成左读右改", ts: "2026-09-13T01:00:00.000Z" }, { role: "assistant", text: "Done: sessionMetaHtml now splits meta-read / meta-act", ts: "2026-09-13T01:00:01.000Z" }]);
      store.upsert(row("legacy:new", { lastAt: 200 }), [{ role: "assistant", text: "ctx 百分比改成按 1M 窗口算", ts: "2026-09-13T02:00:00.000Z" }, { role: "tool", name: "Bash", text: "giant tool output should never enter fts", ts: "" }]);
      expect(store.search("giant tool output").length).toBe(0);                   // V4：工具输出不入库，杜绝索引膨胀
      expect(store.search("左读右改").map((h) => h.key)).toEqual(["legacy:old"]);
      expect(store.search("左读右改")[0].snippet).toContain("[左读右改]");
      expect(store.search("META-ACT").map((h) => h.key)).toEqual(["legacy:old"]);
      expect(store.search("1M").map((h) => h.key)).toEqual(["legacy:new"]);   // 2 个字符：LIKE 兜底
      expect(store.search("%").length).toBe(0);                                  // LIKE 通配符被转义，不是"全部命中"
      expect(store.search("百分比 OR 信息条").length).toBe(0);                   // 整串当子串，不解释 FTS 语法
      expect(store.search("改成").map((h) => h.key).sort()).toEqual(["legacy:new", "legacy:old"]);
      expect(store.search("改成")[0].key).toBe("legacy:new");                     // 新会话在前
      expect(store.search("改").length).toBe(0);                                   // 1 个字符：服务端直接挡掉，不做全表 LIKE
      expect(store.stats()).toMatchObject({ sessions: 2, messages: 3 });         // 空文本行不进库
      // 同一会话重入库：旧行全部替换，FTS 同步
      store.upsert(row("legacy:old", { lastAt: 40 * 86_400_000, signature: "sig-2" }), [{ role: "assistant", text: "全新内容", ts: "" }]);
      expect(store.search("左读右改").length).toBe(0);
      expect(store.search("全新内容").map((h) => h.key)).toEqual(["legacy:old"]);
      expect(store.get("legacy:old")?.signature).toBe("sig-2");
      expect(store.signatures().get("legacy:new")).toBe("sig-1");
      store.remove("legacy:new");
      expect(store.stats()).toMatchObject({ sessions: 1, messages: 1 });
      // 30 天滚动裁剪：保留 sessions 摘要行，清理过期非活跃会话的 messages 明细
      store.upsert(row("legacy:stale", { lastAt: 1_000, turn: "idle" }), [{ role: "user", text: "三十天前的历史消息", ts: "" }]);
      expect(store.pruneOldMessages(30, 40 * 86_400_000)).toBe(1);
      expect(store.get("legacy:stale")).not.toBeNull();
      expect(store.search("三十天前").length).toBe(0);
      // 仅活动态/签名变化（正文未变）时跳过 messages 表重写（保留既有 rowid），正文变化时照常重写
      store.upsert(row("legacy:keep", { signature: "sig-a", turn: "running", lastAt: 500 }), [{ role: "user", text: "保持不变的正文", ts: "2026-09-13T03:00:00.000Z" }]);
      const idBefore = (store as any).db.query("select id from messages where key = 'legacy:keep'").get().id;
      store.upsert(row("legacy:keep", { signature: "sig-b", turn: "idle", lastAt: 600 }), [{ role: "user", text: "保持不变的正文", ts: "2026-09-13T03:00:00.000Z" }]);
      const idAfterSame = (store as any).db.query("select id from messages where key = 'legacy:keep'").get().id;
      expect(idAfterSame).toBe(idBefore);
      expect(store.get("legacy:keep")).toMatchObject({ signature: "sig-b", turn: "idle", lastAt: 600 });
      store.upsert(row("legacy:keep", { signature: "sig-c", turn: "idle", lastAt: 700 }), [{ role: "user", text: "正文已更新", ts: "2026-09-13T03:00:00.000Z" }]);
      expect(store.search("正文已更新").map((h) => h.key)).toEqual(["legacy:keep"]);
      expect(store.search("保持不变的正文")).toEqual([]);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  test("schema 版本不对就删库重建；坏库也不抛", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-schema-")), file = join(root, "sessions.sqlite");
    try {
      const store = new SessionIndexStore(file); store.upsert(row("a"), [{ role: "user", text: "旧数据", ts: "" }]); store.close();
      const { Database } = require("bun:sqlite"); const db = new Database(file); db.run("update meta set value = ? where key = 'schema'", [String(SESSION_INDEX_SCHEMA + 1)]); db.close();
      const reopened = new SessionIndexStore(file);
      expect(reopened.stats()).toMatchObject({ sessions: 0, messages: 0 });
      reopened.close();
      writeFileSync(file, "not a database"); rmSync(file + "-wal", { force: true }); rmSync(file + "-shm", { force: true });
      const rebuilt = new SessionIndexStore(file);
      expect(rebuilt.stats()).toMatchObject({ sessions: 0 });
      rebuilt.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("summarizeMessages 与侧栏口径一致：末句取最后一条有字的 user/assistant，用户消息加「我：」；自动压缩系统分隔线不推进 lastAt 也不计 userMsgs", () => {
    expect(summarizeMessages([{ role: "user", text: "问", ts: "2026-09-13T00:00:00.000Z" }, { role: "assistant", text: "答", ts: "2026-09-13T00:00:01.000Z" }, { role: "tool", name: "Bash", text: "ls", ts: "" }]))
      .toEqual({ msgs: 3, userMsgs: 1, lastText: "答", lastRole: "assistant", lastAt: Date.parse("2026-09-13T00:00:01.000Z") });
    expect(summarizeMessages([
      { role: "user", text: "盘点置顶与需要我", ts: "2026-12-08T02:52:44.000Z" },
      { role: "assistant", text: "方案已给出", ts: "2026-12-08T03:00:27.607Z" },
      { role: "system", name: "compact", text: "系统已自动压缩上下文", ts: "2026-12-08T03:01:06.287Z" },
    ])).toEqual({
      msgs: 3,
      userMsgs: 1,
      lastText: "方案已给出",
      lastRole: "assistant",
      lastAt: Date.parse("2026-12-08T03:00:27.607Z"),
    });
    expect(summarizeMessages([{ role: "user", text: "  追问 ", ts: "" }]).lastText).toBe("我：追问");
  });

  test("末句跳过斜杠命令、决定信封、系统行、中断标记，往前找最后一句真话；全是这些就空串", () => {
    const m = (role: string, text: string) => ({ role, text, ts: "" }) as any;
    const envelope = wrapDecisions(["批准：git push"], "");
    expect(summarizeMessages([m("user", "帮我修登录"), m("assistant", "修好了，已推分支"), m("user", "/compact"), m("assistant", "<system-reminder>ctx</system-reminder>"), m("user", "/model opus"), m("user", "[Request interrupted by user]"), m("user", envelope)]))
      .toMatchObject({ lastText: "修好了，已推分支", lastRole: "assistant", userMsgs: 5 });
    // 信封后面跟着用户这轮的话：显示那句话，不是整段跳过
    expect(summarizeMessages([m("assistant", "旧回答"), m("user", wrapDecisions(["拒绝：rm -rf"], "换个办法删缓存"))]).lastText).toBe("我：换个办法删缓存");
    expect(summarizeMessages([m("user", "/clear"), m("user", "<command-name>/compact</command-name>"), m("user", "  ")]).lastText).toBe("");
    // 路径开头的话不是命令
    expect(summarizeMessages([m("user", "/Users/dev/a.ts 这个文件看下")]).lastText).toBe("我：/Users/dev/a.ts 这个文件看下");
    expect(isPreviewNoise("/compact")).toBe(true);
    expect(isPreviewNoise("/model opus")).toBe(true);
    expect(isPreviewNoise("/tmp/x 里有啥")).toBe(false);
    for (const real of ["/tmp 满了怎么办", "/api 返回 500", "/v3 分支合了吗", "/btw 顺便看下", "/compact\n然后再跑一遍测试"]) expect(isPreviewNoise(real)).toBe(false);
    expect(summarizeMessages([m("assistant", "旧"), m("user", "/btw 顺便看下日志")]).lastText).toBe("我：/btw 顺便看下日志");
    expect(isPreviewNoise("/clear")).toBe(true);
    expect(isPreviewNoise("/effort high")).toBe(true);
  });

  test("预览规则升级：已有索引打开时只在库里重算末句，不用重投影", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-preview-")), file = join(root, "sessions.sqlite");
    try {
      const store = new SessionIndexStore(file);
      store.upsert(row("legacy:a", { lastText: "我：/compact", lastRole: "user" }), [{ role: "assistant", text: "真回答", ts: "" }, { role: "user", text: "/compact", ts: "" }]);
      store.close();
      const { Database } = require("bun:sqlite"); const db = new Database(file); db.run("delete from meta where key = 'preview'"); db.close();
      const reopened = new SessionIndexStore(file);
      expect(reopened.get("legacy:a")).toMatchObject({ lastText: "真回答", lastRole: "assistant", signature: "sig-1" });
      reopened.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("预览自愈（W8：预发布 4519 的「我：/compact」）", () => {
  test("多条噪音行连续自愈、自愈后再 get：不触发 bun:sqlite 的语句误用（预发布 /api/dev/recent 曾因此 500）", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-heal2-")), file = join(root, "sessions.sqlite");
    try {
      const store = new SessionIndexStore(file);
      for (const k of ["legacy:a", "legacy:b", "legacy:c"]) store.upsert(row(k, { lastText: "我：/compact", lastRole: "user" }), [{ role: "assistant", text: `真回答 ${k}`, ts: "" }, { role: "user", text: "/compact", ts: "" }, { role: "user", text: "/clear", ts: "" }]);
      expect(store.list().map((r) => r.lastText).sort()).toEqual(["真回答 legacy:a", "真回答 legacy:b", "真回答 legacy:c"]);
      expect(store.get("legacy:b")?.lastText).toBe("真回答 legacy:b");
      expect(store.list().map((r) => r.lastRole)).toEqual(["assistant", "assistant", "assistant"]);
      store.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("meta 已是当前版本、末句却是噪音（没有这套规则的旧代码写进来的）：读的时候就地重算并写回", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-heal-")), file = join(root, "sessions.sqlite");
    try {
      const store = new SessionIndexStore(file);   // 打开即把 meta 设成当前版本
      store.upsert(row("runner:a", { lastText: "我：/compact", lastRole: "user" }), [{ role: "assistant", text: "那次是 cdpe 会话起了一个永远不会退出的后台进程", ts: "" }, { role: "user", text: "/compact", ts: "" }]);
      store.upsert(row("runner:b", { lastText: "我：/tmp 满了怎么办", lastRole: "user" }), [{ role: "user", text: "/tmp 满了怎么办", ts: "" }]);
      expect(store.list().find((r) => r.key === "runner:a")).toMatchObject({ lastText: "那次是 cdpe 会话起了一个永远不会退出的后台进程", lastRole: "assistant" });
      expect(store.get("runner:b")).toMatchObject({ lastText: "我：/tmp 满了怎么办" });   // 真话不动
      store.close();
      const { Database } = require("bun:sqlite"); const db = new Database(file);
      expect(db.query("select last_text from sessions where key = 'runner:a'").get().last_text).toBe("那次是 cdpe 会话起了一个永远不会退出的后台进程");   // 写回了，下次不用再算
      db.close();
      // 写不进（别的连接占着写锁）：读照样成功，返回修好的那一行（M6）
      const store2 = new SessionIndexStore(file);
      store2.upsert(row("runner:c", { lastText: "我：/clear", lastRole: "user" }), [{ role: "assistant", text: "答过了", ts: "" }, { role: "user", text: "/clear", ts: "" }]);
      const locker = new Database(file); locker.run("pragma busy_timeout = 0"); locker.run("begin immediate");
      (store2 as any).db.run("pragma busy_timeout = 0");
      expect(store2.get("runner:c")).toMatchObject({ lastText: "答过了" });
      locker.run("rollback"); locker.close(); store2.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("session index sweep（子进程：DATA 来自 OWNWARD_DATA_ROOT）", () => {
  test("legacy 文件与 runner journal 都进索引；recent/search 只读库；签名没变的会话不重投影", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-sweep-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true });
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "runner-task", project: "alpha", cwd, task: "runner 会话", mode: "claude-bg", engine: true, startedAt: "2026-09-13T09:00:00.000Z", status: "running" },
        { id: "legacy-task", project: "beta", cwd, task: "老会话", mode: "claude-bg", engine: true, startedAt: "2026-09-12T08:00:00.000Z", status: "exited" },
        { id: "empty-task", project: "gamma", cwd, task: "空壳", mode: "claude-bg", engine: true, startedAt: "2026-09-11T08:00:00.000Z", status: "exited" },
      ]));
      writeFileSync(join(data, "tasks/legacy-task.session.json"), JSON.stringify({ messages: [{ role: "user", text: "怎么给发布事务加探针超时", ts: "2026-09-12T08:00:00.000Z" }, { role: "assistant", text: "用 OWNWARD_OBSERVATION_TIMEOUT_SEC", ts: "2026-09-12T08:00:05.000Z" }], pending: [{ toolName: "AskUserQuestion", brief: "请选择" }], lastActivityAt: 1789200000000 }));
      const script = `
        import { SessionRepository } from ${JSON.stringify(join(import.meta.dir, "sessions/repository.ts"))};
        import { RunnerCommandJournal, RunnerEventJournal } from ${JSON.stringify(join(import.meta.dir, "runner/journals.ts"))};
        import { sweepSessionIndex, sessionIndex } from ${JSON.stringify(join(import.meta.dir, "session-index.ts"))};
        const data=${JSON.stringify(data)},cwd=${JSON.stringify(cwd)};
        new SessionRepository(data).bind({taskId:"runner-task",providerId:"claude",nativeRef:"native-1",cwd,source:"native"});
        // 老任务在仓库里只有 legacy 身份记录：正文仍在 session.json，必须照样进索引
        new SessionRepository(data).bind({taskId:"legacy-task",providerId:"claude",nativeRef:"legacy-native",cwd,source:"legacy"});
        const commands=new RunnerCommandJournal(data),events=new RunnerEventJournal(data);
        const turn=(n)=>{const c=commands.accept({commandId:"c"+n,kind:"start-run",runId:"r"+n,sessionId:"runner-task",providerId:"claude",input:JSON.stringify({text:"第"+n+"问：信息条怎么分家"})},"2026-09-13T09:0"+n+":00.000Z").record;events.append({eventId:"s"+n,type:"started",at:"2026-09-13T09:0"+n+":00.100Z",commandId:c.commandId,runId:c.runId,sessionId:"runner-task",providerId:"claude"});events.append({eventId:"m"+n,type:"message-completed",at:"2026-09-13T09:0"+n+":01.000Z",commandId:c.commandId,runId:c.runId,sessionId:"runner-task",providerId:"claude",payload:JSON.stringify({role:"assistant",text:"第"+n+"答：左读右改，meta-read 在左"})});events.append({eventId:"d"+n,type:"completed",at:"2026-09-13T09:0"+n+":02.000Z",commandId:c.commandId,runId:c.runId,sessionId:"runner-task",providerId:"claude"});};
        turn(1);
        const first=await sweepSessionIndex({dataRoot:data});
        const rowsAfterFirst=sessionIndex(data).list().map(r=>[r.key,r.msgs,r.userMsgs,r.lastText,r.turn,r.pending]).sort();
        const idle=await sweepSessionIndex({dataRoot:data,force:false,maxAgeMs:0});
        turn(2);
        const second=await sweepSessionIndex({dataRoot:data,maxAgeMs:0});
        const {handleWorkbench}=await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const get=async(path)=>{const url=new URL("http://localhost"+path);return await (await handleWorkbench(new Request(url),url)).json();};
        const recent=await get("/api/dev/recent");
        const searchRunner=await get("/api/search?q=左读右改");
        const searchLegacy=await get("/api/search?q=探针超时");
        const searchLegacyAnswer=await get("/api/search?q=observation_timeout");
        const status=await get("/api/index/status");
        const rebuilt=await (await handleWorkbench(new Request("http://localhost/api/index/rebuild",{method:"POST"}),new URL("http://localhost/api/index/rebuild"))).json();
        // 任务被删：下一轮扫描回收它的行，搜索不再命中
        const {writeFileSync,readFileSync}=await import("fs");
        writeFileSync(data+"/tasks.json",JSON.stringify(JSON.parse(readFileSync(data+"/tasks.json","utf8")).filter(t=>t.id!=="legacy-task")));
        const gc=await sweepSessionIndex({dataRoot:data,maxAgeMs:0});
        const afterGc=[gc.removed,sessionIndex(data).list().map(r=>r.key).sort(),(await get("/api/search?q=探针超时")).hits.length];
        console.log(JSON.stringify({first:[first.updated,first.runner,first.legacy,first.errors],rowsAfterFirst,idle:[idle.updated,idle.errors],second:[second.updated,second.runner,second.legacy],recent:recent.map(r=>({id:r.id,msgs:r.msgs,userMsgs:r.userMsgs,last:r.last,pending:r.runnerState.pending,turn:r.runnerState.turn,backend:r.backend})),searchRunner:searchRunner.hits.map(h=>[h.taskId,h.role,h.project,h.snippet]),searchLegacy:searchLegacy.hits.map(h=>[h.taskId,h.role,h.title]),searchLegacyAnswer:searchLegacyAnswer.hits.length,status:[status.sessions,status.messages,status.lastSweep.scanned],rebuilt:[rebuilt.ok,rebuilt.report.updated],afterGc}));`;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const r = JSON.parse(out.trim().split("\n").at(-1)!);
      expect(r.first).toEqual([2, 1, 1, []]);                                   // runner + legacy 各一；空壳任务没来源
      expect(r.rowsAfterFirst).toEqual([
        ["legacy:legacy-task", 2, 1, "用 OWNWARD_OBSERVATION_TIMEOUT_SEC", "", [{ toolName: "AskUserQuestion", brief: "请选择" }]],
        ["runner:runner-task", 2, 1, "第1答：左读右改，meta-read 在左", "idle", []],
      ]);
      expect(r.idle).toEqual([0, []]);                                            // 没变化：一个会话都不重投影
      expect(r.second).toEqual([1, 1, 0]);                                        // 只有追加了一轮的 runner 会话重入库
      expect(r.recent).toEqual([
        { id: "runner-task", msgs: 4, userMsgs: 2, last: "第2答：左读右改，meta-read 在左", pending: [], turn: "idle", backend: "claude" },
        { id: "legacy-task", msgs: 2, userMsgs: 1, last: "用 OWNWARD_OBSERVATION_TIMEOUT_SEC", pending: [{ toolName: "AskUserQuestion", brief: "请选择" }], turn: "", backend: "claude" },
      ]);
      expect(r.searchRunner).toEqual([["runner-task", "assistant", "alpha", "第2答：[左读右改]，meta-read 在左"], ["runner-task", "assistant", "alpha", "第1答：[左读右改]，meta-read 在左"]]);
      expect(r.searchLegacy).toEqual([["legacy-task", "user", "老会话"]]);
      expect(r.searchLegacyAnswer).toBe(1);                                       // 大小写不敏感
      expect(r.status).toEqual([2, 6, 3]);
      expect(r.rebuilt).toEqual([true, 2]);
      expect(r.afterGc).toEqual([1, ["runner:runner-task"], 0]);
      expect(readFileSync(join(data, "index", "sessions-v4.sqlite")).length).toBeGreaterThan(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  test("缺失的 legacy Codex rollout 在同一小时内短路跳过，不重复扫描 ~/.codex/sessions；force 时可重扫发现", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-codex-miss-")), data = join(root, "data"), cwd = join(root, "project"), fakeHome = join(root, "home");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(fakeHome, ".codex", "sessions"), { recursive: true });
      const rolloutId = "00000000-0000-4000-8000-000000000099";
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "cdx-lost", project: "beta", cwd, task: "老 codex", mode: "codex-bg", engine: true, startedAt: "2026-09-12T08:00:00.000Z", status: "exited" },
      ]));
      writeFileSync(join(data, "tasks/cdx-lost.codex.json"), JSON.stringify({ rolloutId, home: "codex" }));
      const script = `
        import { mkdirSync, utimesSync, writeFileSync } from "fs";
        import { join } from "path";
        import { sweepSessionIndex, sessionIndex } from ${JSON.stringify(join(import.meta.dir, "session-index.ts"))};
        const data = ${JSON.stringify(data)}, fakeHome = ${JSON.stringify(fakeHome)}, rolloutId = ${JSON.stringify(rolloutId)};
        await sweepSessionIndex({ dataRoot: data, maxAgeMs: 0 });
        const sig1 = sessionIndex(data).get("codex:cdx-lost")?.signature;
        // 首次记录 codex:missing:<hour> 后补放 rollout 文件：常规轮询应在同一小时内短路，不扫磁盘
        const dir = join(fakeHome, ".codex", "sessions", "2026", "12", "04");
        mkdirSync(dir, { recursive: true });
        const rolloutFile = join(dir, "rollout-2026-12-04T00-00-00-" + rolloutId + ".jsonl");
        writeFileSync(rolloutFile, JSON.stringify({ timestamp: "2026-12-04T00:00:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "迟来的 rollout 正文" }] } }) + "\\n");
        const past = new Date(Date.now() - 60_000);
        utimesSync(rolloutFile, past, past);
        const skipped = await sweepSessionIndex({ dataRoot: data, maxAgeMs: 0 });
        const sig2 = sessionIndex(data).get("codex:cdx-lost")?.signature;
        const forced = await sweepSessionIndex({ dataRoot: data, force: true, maxAgeMs: 0 });
        const rowAfterForce = sessionIndex(data).get("codex:cdx-lost");
        console.log(JSON.stringify({ sig1, sig2, skippedUpdated: skipped.updated, forcedCodex: forced.codex, lastText: rowAfterForce?.lastText }));`;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data, HOME: fakeHome }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const r = JSON.parse(out.trim().split("\n").at(-1)!);
      expect(r.sig1).toMatch(/^codex:missing:\d+$/);
      expect(r.sig2).toBe(r.sig1);
      expect(r.skippedUpdated).toBe(0);
      expect(r.forcedCodex).toBe(1);
      expect(r.lastText).toBe("迟来的 rollout 正文");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  test("历史 legacy 会话已退出（如 exitCode 130）但 .session.json 残留 turn=running：增量扫描凭 legacy:v2 签名自动自愈，不再卡进行中或阻断归档", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-index-legacy-130-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true });
      const startedAt = "2026-12-10T01:00:00.000Z", endedAt = "2026-12-10T02:00:00.000Z";
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "legacy-130", project: "cockpit", cwd, task: "重构支持多用户自定义", title: "重构支持多用户自定义", mode: "claude-bg", engine: true, startedAt, endedAt, status: "exited", exitCode: 130 },
      ]));
      writeFileSync(join(data, "tasks/legacy-130.session.json"), JSON.stringify({
        toolSessionId: "legacy-130-ref",
        turn: "running",
        pending: [{ toolName: "Bash", brief: "stale" }],
        messages: [
          { role: "user", text: "重构支持多用户自定义", ts: startedAt },
          { role: "assistant", text: "继续迁移路径调用点。先把要改的文件读出来：", ts: endedAt },
        ],
        lastActivityAt: Date.parse(endedAt),
      }));
      const script = `
        import { statSync } from "fs";
        import { join } from "path";
        import { sweepSessionIndex, sessionIndex, normalizeLegacySessionState } from ${JSON.stringify(join(import.meta.dir, "session-index.ts"))};
        import { projectWorkItems } from ${JSON.stringify(join(import.meta.dir, "work-items.ts"))};
        const data = ${JSON.stringify(data)};
        const st = statSync(join(data, "tasks/legacy-130.session.json"));
        // 预先写入旧版签名（legacy:<size>:<mtime>）+ 残留 turn=running 的脏索引行，验证无需 force/重建库即可自动自愈
        sessionIndex(data).upsert({
          key: "legacy:legacy-130", kind: "legacy", sessionId: "legacy-130", taskId: "legacy-130", providerId: "claude",
          signature: "legacy:" + st.size + ":" + st.mtimeMs, source: join(data, "tasks/legacy-130.session.json"),
          msgs: 2, userMsgs: 1, lastText: "继续迁移路径调用点。", lastRole: "assistant", lastAt: Date.parse(${JSON.stringify(endedAt)}),
          turn: "running", pending: [{ toolName: "Bash", brief: "stale" }],
        }, []);
        const report = await sweepSessionIndex({ dataRoot: data, maxAgeMs: 0 });
        const healedRow = sessionIndex(data).get("legacy:legacy-130");
        const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const get = async (path) => { const u = new URL("http://localhost" + path); return await (await handleWorkbench(new Request(u), u)).json(); };
        const post = async (path, body) => { const u = new URL("http://localhost" + path); return await (await handleWorkbench(new Request(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), u)).json(); };
        const recent = await get("/api/dev/recent");
        const projected = projectWorkItems(recent, null, null, { since: 0, seen: {} }, Date.parse("2026-12-10T03:00:00.000Z"));
        const archiveRes = await post("/api/sessions/archive", { id: "legacy-130" });
        const recentAfter = await get("/api/dev/recent");
        const archivedAfter = await get("/api/dev/recent?archived=1");
        const normActive = normalizeLegacySessionState({ status: "running" }, { turn: "running", pending: [{ toolName: "Bash" }] });
        console.log(JSON.stringify({ report, healedRow, recent, projected, archiveRes, recentAfter, archivedAfter, normActive }));
      `;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const r = JSON.parse(out.trim().split("\n").at(-1)!);
      expect(r.report.legacy).toBe(1);
      expect(r.healedRow).toMatchObject({ turn: "idle", pending: [] });
      expect(r.healedRow.signature.startsWith("legacy:v2:")).toBeTrue();
      expect(r.recent[0]).toMatchObject({ id: "legacy-130", status: "exited", exitCode: 130, runnerState: { turn: "idle", pending: [] } });
      expect(r.projected[0]).toMatchObject({
        id: "legacy-130",
        column: "needs-you",
        failed: true,
        nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "failed" }],
      });
      expect(r.archiveRes.ok).toBeTrue();
      expect(r.recentAfter).toEqual([]);
      expect(r.archivedAfter.map((x: any) => x.id)).toEqual(["legacy-130"]);
      expect(r.normActive).toEqual({ turn: "running", pending: [{ toolName: "Bash", brief: undefined }] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);
});
