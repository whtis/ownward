import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createAsyncSnapshotCache } from "./workbench.ts";

describe("recent Ownward sessions", () => {
  test("cold concurrent snapshots share one load and reuse it until TTL expiry", async () => {
    let now = 0, loads = 0, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const snapshot = createAsyncSnapshotCache<string>(5_000, () => now);
    const first = snapshot(async () => { loads++; await gate; return "first"; });
    const second = snapshot(async () => { loads++; return "duplicate"; });
    expect(loads).toBe(1);
    release();
    expect(await Promise.all([first, second])).toEqual(["first", "first"]);
    expect(await snapshot(async () => { loads++; return "cached"; })).toBe("first");
    expect(loads).toBe(1);
    now = 5_000;
    expect(await snapshot(async () => { loads++; return "refreshed"; })).toBe("refreshed");
    expect(loads).toBe(2);
  });

  test("failed snapshot loads are not cached and release the single-flight", async () => {
    let loads = 0;
    const snapshot = createAsyncSnapshotCache<string>(60_000);
    await expect(snapshot(async () => { loads++; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await snapshot(async () => { loads++; return "recovered"; })).toBe("recovered");
    expect(loads).toBe(2);
  });

  test("Runner-native task is visible without legacy task sidecars", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-recent-runner-")), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(root, "data"));
      writeFileSync(join(root, "data/tasks.json"), JSON.stringify([
        { id: "task-new", project: "project", projectDir: cwd, cwd, task: "首轮问题", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:00:00.000Z", status: "running" },
        { id: "task-accepted", project: "project", projectDir: cwd, cwd, task: "刚刚派发", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:01:00.000Z", status: "running" },
        { id: "task-adopted", project: "project", projectDir: cwd, cwd, task: "旧首问", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:02:00.000Z", status: "running" },
        { id: "multi-old", project: "project", projectDir: cwd, cwd, task: "旧别名", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:03:00.000Z", status: "running" },
        { id: "multi-new", project: "project", projectDir: cwd, cwd, task: "新别名", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:04:00.000Z", status: "running" },
        { id: "task-reset", project: "project", projectDir: cwd, cwd, task: "新会话输入", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:06:00.000Z", status: "running" },
      ]));
      const script = `
        import { SessionRepository } from ${JSON.stringify(join(import.meta.dir, "sessions/repository.ts"))};
        import { RunnerCommandJournal, RunnerEventJournal } from ${JSON.stringify(join(import.meta.dir, "runner/journals.ts"))};
        import { readInitialHistorySnapshot, writeInitialHistory } from ${JSON.stringify(join(import.meta.dir, "kernel/sessions/initial-history.ts"))};
        const data=${JSON.stringify(join(root, "data"))},cwd=${JSON.stringify(cwd)};
        new SessionRepository(data).bind({taskId:"task-new",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000001",cwd,source:"native"});
        new RunnerCommandJournal(data).accept({commandId:"command-new",kind:"start-run",runId:"run-new",sessionId:"task-new",providerId:"codex",input:JSON.stringify({text:"首轮问题"})},"2026-08-18T09:00:00.000Z");
        new RunnerEventJournal(data).append({eventId:"started-new",type:"started",at:"2026-08-18T09:00:00.500Z",commandId:"command-new",runId:"run-new",sessionId:"task-new",providerId:"codex"});
        new RunnerEventJournal(data).append({eventId:"message-new",type:"message-completed",at:"2026-08-18T09:00:01.000Z",commandId:"command-new",runId:"run-new",sessionId:"task-new",providerId:"codex",payload:JSON.stringify({text:"首轮回答"})});
        new RunnerEventJournal(data).append({eventId:"approval-new",type:"approval-requested",at:"2026-08-18T09:00:01.500Z",commandId:"command-new",runId:"run-new",sessionId:"task-new",providerId:"codex",approvalRequestId:"approval-1",payload:JSON.stringify({kind:"question",question:"继续吗？",options:["继续","停止"]})});
        new RunnerCommandJournal(data).accept({commandId:"command-followup",kind:"resume-run",runId:"run-followup",sessionId:"task-new",providerId:"codex",input:JSON.stringify({text:"继续追问"})},"2026-08-18T09:00:02.000Z");
        new SessionRepository(data).bind({taskId:"task-accepted",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000002",cwd,source:"native"});
        new RunnerCommandJournal(data).accept({commandId:"command-accepted",kind:"start-run",runId:"run-accepted",sessionId:"task-accepted",providerId:"codex",input:JSON.stringify({text:"刚刚派发"})},"2026-08-18T09:01:00.000Z");
        const adopted=new SessionRepository(data).bind({taskId:"task-adopted",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000003",cwd,source:"adopted"}),adoptedAt=Date.parse(adopted.createdAt);
        writeInitialHistory(data,{sessionId:"task-adopted",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000003",messages:[{role:"user",text:"旧首问",ts:new Date(adoptedAt-2000).toISOString()},{role:"assistant",text:"旧回答",ts:new Date(adoptedAt-1000).toISOString()},{role:"user",text:"已回填追问",ts:new Date(adoptedAt+1).toISOString()}]});
        const copiedAt=Date.parse(readInitialHistorySnapshot(data,"task-adopted").copiedAt);
        new RunnerCommandJournal(data).accept({commandId:"command-adopted-overlap",kind:"resume-run",runId:"run-adopted-overlap",sessionId:"task-adopted",providerId:"codex",input:JSON.stringify({text:"已回填追问"})},new Date(copiedAt-1).toISOString());
        new RunnerCommandJournal(data).accept({commandId:"command-adopted-race",kind:"resume-run",runId:"run-adopted-race",sessionId:"task-adopted",providerId:"codex",input:JSON.stringify({text:"窗口内未回填"})},new Date(copiedAt-1).toISOString());
        new RunnerCommandJournal(data).accept({commandId:"command-adopted",kind:"resume-run",runId:"run-adopted",sessionId:"task-adopted",providerId:"codex",input:JSON.stringify({text:"接管后追问"})},new Date(copiedAt+1).toISOString());
        new SessionRepository(data).bind({taskId:"multi-old",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000004",cwd,source:"native"});
        new SessionRepository(data).bind({taskId:"multi-new",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000004",cwd,source:"native"});
        new RunnerCommandJournal(data).accept({commandId:"command-multi",kind:"start-run",runId:"run-multi",sessionId:"multi-old",providerId:"codex",input:JSON.stringify({text:"别名会话"})},"2026-08-18T09:03:00.000Z");
        const resetRepo=new SessionRepository(data);resetRepo.bind({taskId:"task-reset",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000005",cwd,source:"native"});
        new RunnerCommandJournal(data).accept({commandId:"command-before-reset",kind:"start-run",runId:"run-before-reset",sessionId:"task-reset",providerId:"codex",input:JSON.stringify({text:"旧会话输入"})},"2026-08-18T09:05:00.000Z");
        new RunnerCommandJournal(data).accept({commandId:"command-reset",kind:"new-session",runId:"run-reset",sessionId:"task-reset",providerId:"codex",input:"{}"},"2026-08-18T09:05:01.000Z");resetRepo.beginHistoryReset("task-reset","command-reset");
        new RunnerEventJournal(data).append({eventId:"started-reset",type:"started",at:"2026-08-18T09:05:01.500Z",commandId:"command-reset",runId:"run-reset",sessionId:"task-reset",providerId:"codex"});
        new RunnerEventJournal(data).append({eventId:"completed-reset",type:"completed",at:"2026-08-18T09:05:02.000Z",commandId:"command-reset",runId:"run-reset",sessionId:"task-reset",providerId:"codex"});resetRepo.finishHistoryReset("task-reset","command-reset",true);
        new RunnerCommandJournal(data).accept({commandId:"command-after-reset",kind:"start-run",runId:"run-after-reset",sessionId:"task-reset",providerId:"codex",input:JSON.stringify({text:"新会话输入"})},"2026-08-18T09:06:00.000Z");
        const {handleWorkbench}=await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const url=new URL("http://localhost/api/dev/recent"),response=await handleWorkbench(new Request(url),url);
        console.log(await response.text());`;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: join(root, "data") }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const recent = JSON.parse(out.trim().split("\n").at(-1)!);
      expect(recent).toContainEqual(expect.objectContaining({ id: "task-new", msgs: 3, userMsgs: 2, last: "我：继续追问", runnerState: expect.objectContaining({ pending: [expect.objectContaining({ toolName: "AskUserQuestion" })] }) }));
      expect(recent).toContainEqual(expect.objectContaining({ id: "task-accepted", msgs: 1, userMsgs: 1, last: "我：刚刚派发" }));
      expect(recent).toContainEqual(expect.objectContaining({ id: "task-adopted", msgs: 5, userMsgs: 4, last: "我：接管后追问" }));
      expect(recent).toContainEqual(expect.objectContaining({ id: "multi-new", msgs: 1, userMsgs: 1 }));
      expect(recent.some((item:any) => item.id === "multi-old")).toBeFalse();
      expect(recent).toContainEqual(expect.objectContaining({ id: "task-reset", msgs: 1, userMsgs: 1, last: "我：新会话输入" }));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("corrupt Runner journal degrades to legacy recent sessions", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-recent-corrupt-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(data, "runner"));
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "native", project: "project", cwd, task: "native", mode: "codex-bg", engine: true, startedAt: "2026-08-18T09:00:00.000Z", status: "running" },
        { id: "legacy", project: "project", cwd, task: "legacy", mode: "claude-bg", engine: true, startedAt: "2026-08-18T08:00:00.000Z", status: "exited" },
      ]));
      writeFileSync(join(data, "tasks/legacy.session.json"), JSON.stringify({ messages: [{ role: "user", text: "旧问题" }, { role: "assistant", text: "旧回答" }], pending: [{ toolName: "AskUserQuestion", brief: "请选择" }], lastActivityAt: 1787040000000 }));
      writeFileSync(join(data, "runner/events.jsonl"), "{broken}\n");
      const script = `import{SessionRepository}from ${JSON.stringify(join(import.meta.dir,"sessions/repository.ts"))};const data=${JSON.stringify(data)},cwd=${JSON.stringify(cwd)};new SessionRepository(data).bind({taskId:"native",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000009",cwd,source:"native"});const{handleWorkbench}=await import(${JSON.stringify(join(import.meta.dir,"workbench.ts"))});const u=new URL("http://localhost/api/dev/recent"),r=await handleWorkbench(new Request(u),u);console.log(JSON.stringify({status:r.status,body:await r.json()}));`;
      const proc=Bun.spawn([process.execPath,"--eval",script],{cwd:import.meta.dir,env:{...process.env,OWNWARD_DATA_ROOT:data},stdout:"pipe",stderr:"pipe"}),[out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
      expect(code,err).toBe(0);const result=JSON.parse(out.trim().split("\n").at(-1)!);expect(result.status).toBe(200);expect(result.body).toContainEqual(expect.objectContaining({id:"legacy",msgs:2,last:"旧回答",runnerState:{pending:[{toolName:"AskUserQuestion",brief:"请选择"}],turn:""}}));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("归档切分：已归档的从最近消失、archived=1 取到，归档后又有活动的自动回来", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-recent-archived-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(data, "runner"));
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "gone", project: "project", cwd, task: "失败的那条", mode: "claude-bg", engine: true, startedAt: "2026-08-18T08:00:00.000Z", status: "exited", exitCode: 1 },
        { id: "back", project: "project", cwd, task: "归档后又聊了", mode: "claude-bg", engine: true, startedAt: "2026-08-18T08:10:00.000Z", status: "exited", exitCode: 0 },
        { id: "live", project: "project", cwd, task: "没归档过", mode: "claude-bg", engine: true, startedAt: "2026-08-18T08:20:00.000Z", status: "exited", exitCode: 0 },
      ]));
      for (const id of ["gone", "back", "live"]) {
        writeFileSync(join(data, `tasks/${id}.session.json`), JSON.stringify({ messages: [{ role: "user", text: `问 ${id}` }, { role: "assistant", text: `答 ${id}` }], lastActivityAt: 1787040000000 }));
      }
      // gone：归档时刻远在活动之后 → 仍归档；back：归档时刻早于活动 → 自动解除
      writeFileSync(join(data, "archived-sessions.json"), JSON.stringify({ gone: 4102444800000, back: 1 }));
      const call = (path: string) => `(async()=>{const u=new URL("http://localhost${path}");const r=await handleWorkbench(new Request(u),u);return await r.json()})()`;
      const script = `const{handleWorkbench}=await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});` +
        `console.log(JSON.stringify({recent:await ${call("/api/dev/recent")},archived:await ${call("/api/dev/recent?archived=1")},` +
        `search:await ${call("/api/search?q=" + encodeURIComponent("答 gone"))}}));`;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const { recent, archived, search } = JSON.parse(out.trim().split("\n").at(-1)!);
      const ids = (rows: any[]) => rows.map((r) => r.id).sort();
      expect(ids(recent)).toEqual(["back", "live"]);   // back 因为有更新的活动自己回来了
      expect(ids(archived)).toEqual(["gone"]);
      // 两个视图必须互补：同一条不能同时出现在两边
      expect(recent.some((r: any) => archived.some((a: any) => a.id === r.id))).toBeFalse();
      // 归档的行还是完整的会话行，不是残缺骨架——点进去要能打开
      expect(archived[0]).toMatchObject({ id: "gone", msgs: 2, last: "答 gone", project: "project" });
      // 归档只改「最近」列表的可见性，全文搜索必须照样搜得到且正确标出 archived: true
      const goneHit = search.hits.find((h: any) => h.taskId === "gone");
      expect(goneHit).toBeDefined();
      expect(goneHit.archived).toBeTrue();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("批量归档 /api/sessions/archive-batch 同时支持普通任务与 as:<key> 主助手事卡，且 /api/search 可搜已归档主助手事卡", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-batch-archive-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(data, "assistant"), { recursive: true });
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "t-batch", project: "project", cwd, task: "七天前的老任务", mode: "claude-bg", engine: true, startedAt: "2026-08-10T08:00:00.000Z", status: "exited", exitCode: 0 },
      ]));
      writeFileSync(join(data, "tasks/t-batch.session.json"), JSON.stringify({ messages: [{ role: "user", text: "老任务" }, { role: "assistant", text: "完成" }], lastActivityAt: 1786348800000 }));
      writeFileSync(join(data, "assistant/thread.jsonl"), [
        JSON.stringify({ id: "u-arch", role: "user", text: "对比飞书与未读归档方案", ts: "2026-08-10T09:00:00.000Z" }),
        JSON.stringify({ id: "a-arch", role: "assistant", replyTo: "u-arch", text: "已整理好对比结论", ts: "2026-08-10T09:01:00.000Z" }),
      ].join("\n") + "\n");
      const script = `
        const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const post = async (path, body) => {
          const u = new URL("http://localhost" + path);
          const r = await handleWorkbench(new Request(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), u);
          return await r.json();
        };
        const get = async (path) => {
          const u = new URL("http://localhost" + path);
          const r = await handleWorkbench(new Request(u), u);
          return await r.json();
        };
        const path = "/api/sessions/archive-batch";
        const rejected = await Promise.all([
          { ids: ["t-batch"] }, { ids: ["t-batch"], skipActive: false },
          { ids: Array(201).fill("t-batch"), skipActive: true },
          { ids: ["as:u-arch"], restore: true, taskIds: [], roomIds: [] },
        ].map(body => post(path, body)));
        const archivedRes = await post(path, { ids: ["t-batch", "as:u-arch"], skipActive: true });
        const searchRes = await get("/api/search?q=" + encodeURIComponent("对比飞书"));
        const restoredRes = await post(path, { ids: archivedRes.ids, restore: true, threadIds: archivedRes.syncedThreadIds, taskIds: archivedRes.syncedTaskIds, roomIds: archivedRes.syncedRoomIds });
        const searchAfter = await get("/api/search?q=" + encodeURIComponent("对比飞书"));
        console.log("__BATCH_ARCHIVE_RES__" + JSON.stringify({ rejected, archivedRes, searchRes, restoredRes, searchAfter }));
      `;
      // skipActive 会读取工作项，隔离本机配置，避免测试刷新真实 PR 列表。
      const proc = Bun.spawn([process.execPath, "--eval", script], {
        cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: root, OWNWARD_CONFIG_OVERLAY: "", OWNWARD_V4_OVERLAY: "" },
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const line = out.split("\n").find((l) => l.startsWith("__BATCH_ARCHIVE_RES__"));
      expect(line, err).toBeDefined();
      const res = JSON.parse(line!.slice("__BATCH_ARCHIVE_RES__".length));
      expect(res.rejected.map((r: any) => r.ok)).toEqual([false, false, false, false]);
      expect(res.archivedRes.ok).toBeTrue();
      expect(res.archivedRes.ids.sort()).toEqual(["as:u-arch", "t-batch"]);
      const asHit = res.searchRes.hits.find((h: any) => h.taskId === "as:u-arch");
      expect(asHit).toMatchObject({ taskId: "as:u-arch", archived: true });
      expect(res.restoredRes.ok).toBeTrue();
      const asHitAfter = res.searchAfter.hits.find((h: any) => h.taskId === "as:u-arch");
      expect(asHitAfter).toMatchObject({ taskId: "as:u-arch", archived: false });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("协作室归档闭环：/api/sessions/archive 支持 room:<id>、不漏出席位任务、进 archived=1 与 /api/search、保留 updatedAt 并可一键恢复", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-room-archive-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true });
      const roomUpdatedAt = "2026-08-10T09:30:00.000Z";
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "t-normal", project: "project", cwd, task: "普通独立任务", mode: "claude-bg", engine: true, startedAt: "2026-08-10T08:00:00.000Z", status: "exited", exitCode: 0 },
        { id: "room-dev-seat", project: "project", cwd, task: "协作室研发底层席位任务", mode: "claude-bg", engine: true, startedAt: "2026-08-10T08:30:00.000Z", status: "exited", exitCode: 0 },
        { id: "room-qa-seat", project: "project", cwd, task: "协作室验收底层席位任务", mode: "claude-bg", engine: true, startedAt: "2026-08-10T08:40:00.000Z", status: "exited", exitCode: 0 },
      ]));
      writeFileSync(join(data, "tasks/t-normal.session.json"), JSON.stringify({ messages: [{ role: "user", text: "普通独立任务" }, { role: "assistant", text: "完成" }], lastActivityAt: 1786348800000 }));
      writeFileSync(join(data, "tasks/room-dev-seat.session.json"), JSON.stringify({ messages: [{ role: "user", text: "席位研发" }, { role: "assistant", text: "完成" }], lastActivityAt: 1786350600000 }));
      writeFileSync(join(data, "tasks/room-qa-seat.session.json"), JSON.stringify({ messages: [{ role: "user", text: "席位验收" }, { role: "assistant", text: "通过" }], lastActivityAt: 1786351200000 }));
      writeFileSync(join(data, "pinned-sessions.json"), JSON.stringify([
        { kind: "room", ref: "rm-20261209-arc001", project: "project", title: "双端协议联调协作室", pinnedAt: 1786352000000 },
      ]));
      const script = `
        const { cfg } = await import(${JSON.stringify(join(import.meta.dir, "util.ts"))});
        cfg.labs = { rooms: true };
        if (cfg.connectors?.github) cfg.connectors.github.enabled = false;
        const { saveRoom, appendTimeline, getRoom } = await import(${JSON.stringify(join(import.meta.dir, "rooms/store.ts"))});
        const { listPinned } = await import(${JSON.stringify(join(import.meta.dir, "pinned-sessions.ts"))});
        const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        saveRoom({
          id: "rm-20261209-arc001",
          title: "双端协议联调协作室",
          goal: "对齐 iOS 与 Android 推送协议",
          scope: "private",
          project: "project",
          repoDir: ${JSON.stringify(cwd)},
          stage: "dev",
          status: "waiting_human",
          deliveryPolicy: "gated",
          autoShipAfterQa: false,
          participants: [
            { seat: "dev", roleId: "owner-proj", roleName: "项目研发", mode: "rw", taskId: "room-dev-seat", status: "done" },
            { seat: "qa", roleId: "qa-verifier", roleName: "独立验收", mode: "ro", taskId: "room-qa-seat", status: "done" },
          ],
          activeSeat: null,
          budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
          channels: [{ kind: "ownward-web" }],
          createdAt: "2026-08-10T08:20:00.000Z",
          updatedAt: ${JSON.stringify(roomUpdatedAt)},
          createdBy: "human",
          summary: "协议字段已定稿",
        });
        appendTimeline("rm-20261209-arc001", {
          type: "role_reply",
          actor: { kind: "role", roleId: "owner-proj", name: "项目研发", seat: "dev" },
          text: "已在协作室确认推送信封字段加密方案",
        });
        const post = async (path, body) => {
          const u = new URL("http://localhost" + path);
          const r = await handleWorkbench(new Request(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), u);
          return { status: r.status, body: await r.json() };
        };
        const get = async (path) => {
          const u = new URL("http://localhost" + path);
          const r = await handleWorkbench(new Request(u), u);
          return await r.json();
        };
        const recentBefore = await get("/api/dev/recent");
        const workBefore = await get("/api/work/items");
        const archiveRes = await post("/api/sessions/archive", { ids: ["room:rm-20261209-arc001"] });
        const roomAfterArchive = getRoom("rm-20261209-arc001");
        const pinnedAfterArchive = listPinned();
        const workAfterArchive = await get("/api/work/items");
        const recentAfterArchive = await get("/api/dev/recent");
        const archivedList = await get("/api/dev/recent?archived=1");
        const archivedIdx = await get("/api/sessions/archived");
        const searchTitle = await get("/api/search?q=" + encodeURIComponent("双端协议联调"));
        const searchTimeline = await get("/api/search?q=" + encodeURIComponent("信封字段加密"));
        const restoreRes = await post("/api/sessions/archive", { ids: ["room:rm-20261209-arc001"], restore: true });
        const roomAfterRestore = getRoom("rm-20261209-arc001");
        const archivedListAfterRestore = await get("/api/dev/recent?archived=1");
        const workAfterRestore = await get("/api/work/items");
        console.log("__ROOM_ARCHIVE_RES__" + JSON.stringify({
          recentBefore, workBefore, archiveRes, roomAfterArchive, pinnedAfterArchive,
          workAfterArchive, recentAfterArchive, archivedList, archivedIdx,
          searchTitle, searchTimeline, restoreRes, roomAfterRestore,
          archivedListAfterRestore, workAfterRestore,
        }));
        process.exit(0);
      `;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const line = out.split("\n").find((l) => l.startsWith("__ROOM_ARCHIVE_RES__")) || "";
      const res = JSON.parse(line.slice("__ROOM_ARCHIVE_RES__".length));

      // 归档前：协作室席位不漏出到 /api/dev/recent，看板出现协作室卡
      expect(res.recentBefore.map((x: any) => x.id)).toEqual(["t-normal"]);
      expect(res.workBefore.items.some((x: any) => x.id === "room:rm-20261209-arc001")).toBeTrue();

      // 归档后：room.archived=true 且保留原 updatedAt，同步解除置顶
      expect(res.archiveRes.status).toBe(200);
      expect(res.archiveRes.body.ok).toBeTrue();
      expect(res.archiveRes.body.ids).toEqual(["room:rm-20261209-arc001"]);
      expect(res.roomAfterArchive.archived).toBeTrue();
      expect(res.roomAfterArchive.updatedAt).toBe(roomUpdatedAt);
      expect(res.pinnedAfterArchive).toEqual([]);

      // 归档后：看板移出协作室且不漏出底层席位任务，archivedCount 计入该协作室
      expect(res.workAfterArchive.items.some((x: any) => x.id === "room:rm-20261209-arc001")).toBeFalse();
      expect(res.workAfterArchive.items.some((x: any) => x.id === "room-dev-seat" || x.id === "room-qa-seat")).toBeFalse();
      expect(res.workAfterArchive.archivedCount).toBe(1);
      expect(res.recentAfterArchive.map((x: any) => x.id)).toEqual(["t-normal"]);

      // 已归档列表、归档索引与全文搜索均可见并标 archived: true
      expect(res.archivedList).toHaveLength(1);
      expect(res.archivedList[0]).toMatchObject({ id: "room:rm-20261209-arc001", kind: "room", title: "双端协议联调协作室", project: "project" });
      expect(res.archivedIdx.roomsArchived["rm-20261209-arc001"]).toBeGreaterThan(0);
      expect(res.searchTitle.hits.find((h: any) => h.taskId === "room:rm-20261209-arc001")).toMatchObject({ taskId: "room:rm-20261209-arc001", archived: true, mode: "room" });
      expect(res.searchTimeline.hits.find((h: any) => h.taskId === "room:rm-20261209-arc001")).toMatchObject({ taskId: "room:rm-20261209-arc001", archived: true });

      // 恢复后：archived 清除、原 updatedAt 仍保持不误变未读、从已归档列表移出并回到看板
      expect(res.restoreRes.body.ok).toBeTrue();
      expect(res.roomAfterRestore.archived).toBeUndefined();
      expect(res.roomAfterRestore.updatedAt).toBe(roomUpdatedAt);
      expect(res.archivedListAfterRestore).toEqual([]);
      expect(res.workAfterRestore.items.some((x: any) => x.id === "room:rm-20261209-arc001")).toBeTrue();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("HTTP 端到端双向归档同步：/api/assistant/archive 联动侧边栏，/api/sessions/archive 联动主对话事卡", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-bidir-archive-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(data, "assistant"), { recursive: true });
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "t-sync-1", project: "project", cwd, task: "排查归档同步", mode: "claude-bg", engine: true, startedAt: "2026-12-10T08:00:00.000Z", endedAt: "2026-12-10T08:20:00.000Z", status: "exited", exitCode: 0 },
      ]));
      writeFileSync(join(data, "tasks/t-sync-1.session.json"), JSON.stringify({
        messages: [{ role: "user", text: "排查归档同步", ts: "2026-12-10T08:00:00.000Z" }, { role: "assistant", text: "已修好", ts: "2026-12-10T08:20:00.000Z" }],
        lastActivityAt: Date.parse("2026-12-10T08:20:00.000Z"),
      }));
      writeFileSync(join(data, "assistant/thread.jsonl"), [
        JSON.stringify({ id: "u-sync-1", role: "user", text: "排查归档同步", ts: "2026-12-10T08:00:00.000Z" }),
        JSON.stringify({ id: "a-sync-1", role: "assistant", replyTo: "u-sync-1", text: "已派发", ts: "2026-12-10T08:00:05.000Z", dispatch: { taskId: "t-sync-1", mode: "new" } }),
        JSON.stringify({ id: "r-sync-1", role: "assistant", replyTo: "u-sync-1", reportFor: "a-sync-1", text: "已修好", ts: "2026-12-10T08:20:00.000Z", report: { taskId: "t-sync-1", outcome: "done" } }),
      ].join("\n") + "\n");
      const script = `
        const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const post = async (path, body) => {
          const u = new URL("http://localhost" + path);
          const r = await handleWorkbench(new Request(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), u);
          return { status: r.status, body: await r.json() };
        };
        const get = async (path) => {
          const u = new URL("http://localhost" + path);
          return await (await handleWorkbench(new Request(u), u)).json();
        };
        // 1) 主卡片归档 -> 侧边栏任务同步消失并进入已归档
        const cardArch = await post("/api/assistant/archive", { threadId: "u-sync-1", archived: true });
        const recent1 = await get("/api/dev/recent");
        const archived1 = await get("/api/dev/recent?archived=1");
        const as1 = await get("/api/assistant");
        // 2) 侧边栏恢复任务 -> 主卡片同步恢复
        const sessRest = await post("/api/sessions/archive", { ids: ["t-sync-1"], restore: true });
        const recent2 = await get("/api/dev/recent");
        const as2 = await get("/api/assistant");
        // 3) 侧边栏归档任务 -> 主卡片同步归档
        const sessArch = await post("/api/sessions/archive", { ids: ["t-sync-1"] });
        const as3 = await get("/api/assistant");
        const archIdx3 = await get("/api/sessions/archived");
        console.log("__BIDIR__" + JSON.stringify({ cardArch, recent1, archived1, as1, sessRest, recent2, as2, sessArch, as3, archIdx3 }));
        process.exit(0);
      `;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const line = out.split("\n").find((l) => l.startsWith("__BIDIR__")) || "";
      const res = JSON.parse(line.slice("__BIDIR__".length));

      expect(res.cardArch.status).toBe(200);
      expect(res.cardArch.body).toMatchObject({ ok: true, syncedTaskIds: ["t-sync-1"] });
      expect(res.recent1).toEqual([]);
      expect(res.archived1.map((x: any) => x.id)).toEqual(["t-sync-1"]);
      expect(res.as1.archivedThreads["u-sync-1"]).toBeTruthy();

      expect(res.sessRest.status).toBe(200);
      expect(res.sessRest.body).toMatchObject({ ok: true, syncedThreadIds: ["u-sync-1"] });
      expect(res.recent2.map((x: any) => x.id)).toEqual(["t-sync-1"]);
      expect(res.as2.archivedThreads?.["u-sync-1"]).toBeUndefined();

      expect(res.sessArch.status).toBe(200);
      expect(res.sessArch.body).toMatchObject({ ok: true, syncedThreadIds: ["u-sync-1"] });
      expect(res.as3.archivedThreads["u-sync-1"]).toBeTruthy();
      expect(res.archIdx3.assistantArchived["u-sync-1"]).toBeTruthy();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  test("多派发主对话事卡闭环：/api/work/items/:id 返回 assistantThread 回跳与兄弟列表，/api/search 可搜已派发事卡并屏蔽 org-main", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-multi-dispatch-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true }); mkdirSync(join(data, "assistant"), { recursive: true });
      writeFileSync(join(data, "tasks.json"), JSON.stringify([
        { id: "org-main-1", project: "ownward", cwd, kind: "org-main", title: "TIS.ME 主会话", task: "主会话系统上下文", mode: "claude-bg", engine: true, startedAt: "2026-12-13T08:00:00.000Z", status: "running" },
        { id: "20261213-jfws", project: "internal", cwd, roleName: "ownward Owner", title: "核查仓库遗留状态", task: "只读核查 internal", modelInput: true, mode: "claude-bg", engine: true, startedAt: "2026-12-13T10:56:00.000Z", endedAt: "2026-12-13T10:59:00.000Z", status: "exited", exitCode: 0 },
        { id: "20261213-ui3e", project: "erp", cwd, roleName: "ERP Owner", title: "核查本地改动与分支", task: "只读核查 erp", modelInput: true, mode: "claude-bg", engine: true, startedAt: "2026-12-13T10:56:10.000Z", endedAt: "2026-12-13T11:03:00.000Z", status: "exited", exitCode: 0 },
      ]));
      writeFileSync(join(data, "tasks/org-main-1.session.json"), JSON.stringify({
        messages: [{ role: "user", text: "四个仓库未提交代码", ts: "2026-12-13T10:55:00.000Z" }, { role: "assistant", text: "主会话内部编排记录", ts: "2026-12-13T10:57:00.000Z" }],
        lastActivityAt: Date.parse("2026-12-13T10:57:00.000Z"),
      }));
      writeFileSync(join(data, "tasks/20261213-jfws.session.json"), JSON.stringify({
        messages: [{ role: "user", text: "只读核查 internal", ts: "2026-12-13T10:56:00.000Z" }, { role: "assistant", text: "internal 无未推风险", ts: "2026-12-13T10:59:00.000Z" }],
        lastActivityAt: Date.parse("2026-12-13T10:59:00.000Z"),
      }));
      writeFileSync(join(data, "tasks/20261213-ui3e.session.json"), JSON.stringify({
        messages: [{ role: "user", text: "只读核查 erp", ts: "2026-12-13T10:56:10.000Z" }, { role: "assistant", text: "erp 分支已过时", ts: "2026-12-13T11:03:00.000Z" }],
        lastActivityAt: Date.parse("2026-12-13T11:03:00.000Z"),
      }));
      writeFileSync(join(data, "assistant/thread.jsonl"), [
        JSON.stringify({ id: "mxkjlpvh-kze7h", role: "assistant", ts: "2026-12-12T15:01:16.733Z", text: "### 🧹 Git 清理提醒：4 个仓库未提交/未推送" }),
        JSON.stringify({ id: "u-follow", role: "user", ts: "2026-12-13T10:55:04.143Z", threadId: "mxkjlpvh-kze7h", text: "看下四个仓库的未提交代码都是啥" }),
        JSON.stringify({ id: "d-1", role: "assistant", ts: "2026-12-13T10:57:31.916Z", replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "已派两个 Owner 核查", dispatch: { taskId: "20261213-ui3e", mode: "new" } }),
        JSON.stringify({ id: "d-2", role: "assistant", ts: "2026-12-13T10:57:31.916Z", replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "交给 ownward Owner 了", dispatch: { taskId: "20261213-jfws", mode: "new" } }),
      ].join("\n") + "\n");

      const script = `
        const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const get = async (path) => {
          const u = new URL("http://localhost" + path);
          return await (await handleWorkbench(new Request(u), u)).json();
        };
        const detail = await get("/api/work/items/20261213-jfws");
        const searchFollow = await get("/api/search?q=" + encodeURIComponent("四个仓库"));
        const searchRem = await get("/api/search?q=" + encodeURIComponent("清理提醒"));
        console.log("__MULTI__" + JSON.stringify({ detail, searchFollow, searchRem }));
        process.exit(0);
      `;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: data }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const line = out.split("\n").find((l) => l.startsWith("__MULTI__")) || "";
      const res = JSON.parse(line.slice("__MULTI__".length));

      expect(res.detail.ok).toBeTrue();
      expect(res.detail.ask).toBe("看下四个仓库的未提交代码都是啥");
      expect(res.detail.assistantThread).toMatchObject({
        id: "as:mxkjlpvh-kze7h",
        threadId: "mxkjlpvh-kze7h",
      });
      expect(res.detail.assistantThread.siblings.map((s: any) => s.taskId)).toEqual(["20261213-ui3e", "20261213-jfws"]);

      // 搜索既能命中已派发的主对话事卡，又绝不泄漏底层 org-main 主会话
      expect(res.searchFollow.hits.some((h: any) => h.taskId === "as:mxkjlpvh-kze7h")).toBeTrue();
      expect(res.searchFollow.hits.some((h: any) => h.taskId === "org-main-1")).toBeFalse();
      expect(res.searchRem.hits.some((h: any) => h.taskId === "as:mxkjlpvh-kze7h")).toBeTrue();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);
});
