import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
test("revive reopens only terminal actions and preserves snooze state", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-actions-"));
  try {
    const mod = JSON.stringify(join(import.meta.dir, "actions.ts")),
      script = `import{openAction,setActionState,listActions,resolveActionExact}from ${mod};const base={kind:"review",source:"github",title:"x",reason:"x",ref:{}};openAction({id:"s",...base});setActionState("s","snoozed",60);openAction({id:"s",...base},{revive:true});openAction({id:"r",...base});setActionState("r","resolved");openAction({id:"r",...base},{revive:true});openAction({id:"prefix",...base});openAction({id:"prefix-child",...base});const exact=resolveActionExact("prefix","ignored");console.log(JSON.stringify({rows:listActions(true),exact}))`,
      proc = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, OWNWARD_DATA_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      }),
      out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const result = JSON.parse(out.trim().split("\n").at(-1)!), rows = result.rows;
    expect(result.exact).toBeTrue();
    expect(rows.find((x: any) => x.id === "prefix")).toMatchObject({ state: "resolved", resolution: "ignored" });
    expect(rows.find((x: any) => x.id === "prefix-child")).toMatchObject({ state: "open" });
    expect(rows.find((x: any) => x.id === "s")).toMatchObject({
      state: "snoozed",
    });
    expect(rows.find((x: any) => x.id === "s").snoozedUntil).toBeString();
    expect(rows.find((x: any) => x.id === "r")).toMatchObject({
      state: "open",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("批量改状态：一次写盘、只认还在册的 id、快照里被收掉的静默跳过", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-actions-batch-"));
  try {
    const mod = JSON.stringify(join(import.meta.dir, "actions.ts")),
      script = `import{openAction,setActionStates,listActions}from ${mod};const base={kind:"review",source:"github",title:"x",reason:"x",ref:{}};for(const id of["a","b","c"])openAction({id,...base});` +
        // 混一个不存在的 id：今天页勾完到提交之间，某条可能已被别处收掉
        `const done=setActionStates(["a","b","ghost"],"resolved");const none=setActionStates([],"dismissed");const snoozed=setActionStates(["c"],"snoozed",30);` +
        `console.log(JSON.stringify({done,none,snoozed,rows:listActions(true)}))`,
      proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "pipe" }),
      out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const r = JSON.parse(out.trim().split("\n").at(-1)!), by = (id: string) => r.rows.find((x: any) => x.id === id);
    expect(r.done).toBe(2);       // ghost 不计数
    expect(r.none).toBe(0);       // 空选不写盘
    expect(r.snoozed).toBe(1);
    expect(by("a")).toMatchObject({ state: "resolved", resolution: "manual" });
    expect(by("b")).toMatchObject({ state: "resolved", resolution: "manual" });
    expect(by("c")).toMatchObject({ state: "snoozed" });
    expect(by("c").snoozedUntil).toBeString();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** 每个用例独立进程 + 独立数据根：actions.ts 在模块级缓存 DATA 和列表 */
async function runIsolated(prefix: string, script: (mod: string) => string, seed?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    seed?.(root);
    const proc = Bun.spawn([process.execPath, "-e", script(JSON.stringify(join(import.meta.dir, "actions.ts")))], {
        env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "pipe",
      }),
      [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    return { root, r: JSON.parse(out.trim().split("\n").at(-1)!), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  } catch (e) { rmSync(root, { recursive: true, force: true }); throw e; }
}

test("sweepActions：清掉 7 天前过期终态记录，近期终态与 open 保留", async () => {
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString(), fresh = new Date().toISOString();
  const row = (id: string, state: string, updatedAt: string) =>
    ({ id, kind: "reply", source: "lark", title: "x", reason: "x", state, createdAt: old, updatedAt, ref: {} });
  const { r, cleanup } = await runIsolated("ownward-actions-sweep-", (mod) =>
    `import{sweepActions,listActions}from ${mod};` +
    `sweepActions();console.log(JSON.stringify({kept:listActions(true).map(a=>a.id).sort()}))`,
    (root) => writeFileSync(join(root, "actions.json"), JSON.stringify([
      row("oldResolved", "resolved", old), row("oldDismissed", "dismissed", old),
      row("recentResolved", "resolved", fresh), row("oldOpen", "open", old),
    ])));
  try {
    expect(r.kept).toEqual(["oldOpen", "recentResolved"]);
  } finally { cleanup(); }
});

test("/api/actions/state 批量端点：ids 优先、空/超量/坏 state 被挡、部分失效如实回报", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-actions-api-"));
  try {
    const actions = JSON.stringify(join(import.meta.dir, "actions.ts")),
      wb = JSON.stringify(join(import.meta.dir, "workbench.ts")),
      script = `const{openAction,listActions}=await import(${actions});const base={kind:"review",source:"github",title:"x",reason:"x",ref:{}};` +
        `for(const id of["a","b","c","runner-uncertain:t","memory:candidates","memory:goals:2000-W01"])openAction({id,...base});` +
        `const{handleWorkbench}=await import(${wb});` +
        `const post=async(body)=>{const u=new URL("http://localhost/api/actions/state");` +
        `const r=await handleWorkbench(new Request(u,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),u);` +
        `return{status:r.status,body:await r.json()}};` +
        `const out={};` +
        `out.badState=await post({ids:["a"],state:"nope"});` +
        `out.empty=await post({ids:[],state:"resolved"});` +
        `out.tooMany=await post({ids:Array.from({length:501},(_,i)=>"x"+i),state:"resolved"});` +
        `out.mixed=await post({ids:["memory:candidates","b"],state:"resolved"});` +
        `out.unsafe=await post({ids:["runner-uncertain:t","b"],state:"resolved"});` +
        `out.past=await post({id:"memory:goals:2000-W01",state:"resolved"});` +
        `out.partial=await post({ids:["a","ghost"],state:"resolved"});` +
        // ids 与 id 同时给：ids 优先，b 不应被动到
        `out.idsWin=await post({ids:["c"],id:"b",state:"dismissed"});` +
        `out.noId=await post({state:"resolved"});` +
        `out.rows=listActions(true);console.log(JSON.stringify(out));`,
      proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "pipe" }),
      [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const r = JSON.parse(out.trim().split("\n").at(-1)!), by = (id: string) => r.rows.find((x: any) => x.id === id);
    expect(r.badState.status).toBe(400);
    expect(r.empty.status).toBe(400);
    expect(r.tooMany.status).toBe(400);
    expect(r.noId.status).toBe(400);
    expect(r.unsafe.status).toBe(400);
    expect(r.mixed.status).toBe(400);
    expect(r.past.body.ok).toBe(false);
    expect(by("memory:goals:2000-W01").state).toBe("open");
    expect(r.partial.body).toMatchObject({ ok: true, changed: 1 });
    expect(r.partial.body.msg).toContain("已不在待办中");   // 不假装两条都成功
    expect(r.idsWin.body).toMatchObject({ ok: true, changed: 1 });
    expect(by("a")).toMatchObject({ state: "resolved" });
    expect(by("b")).toMatchObject({ state: "open" });        // id 被 ids 压住，没被误伤
    expect(by("c")).toMatchObject({ state: "dismissed" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("onActionChanged：开 / 改 / 收 各推一次快照（Kernel 拍板桥订阅它；actions.ts 不 import 内核）", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-actions-"));
  try {
    const mod = JSON.stringify(join(import.meta.dir, "actions.ts")),
      script = `import{openAction,setActionState,resolveActionExact,onActionChanged}from ${mod};const seen=[];const off=onActionChanged((a,c)=>{seen.push(c+":"+a.id+":"+a.state);a.state="mutated";});const base={kind:"decide",source:"dev",title:"x",reason:"x",ref:{task_id:"t"},options:["a","b"]};openAction({id:"dev:1",...base});openAction({id:"dev:1",...base,title:"y"});setActionState("dev:1","snoozed");resolveActionExact("dev:1","option:a");openAction({id:"dev:2",...base});setActionState("dev:2","dismissed");off();openAction({id:"dev:3",...base});console.log(JSON.stringify(seen))`,
      proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "pipe" }),
      out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual(["open:dev:1:open", "update:dev:1:open", "update:dev:1:snoozed", "settle:dev:1:resolved", "open:dev:2:open", "settle:dev:2:dismissed"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
