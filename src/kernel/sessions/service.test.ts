import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readRunJournalStrict, RunRepository } from "../../runs/repository.ts";
import { SessionRepository } from "../../sessions/repository.ts";
import type { RunnerEventRecord } from "../../runner/journals.ts";
import { archiveRunnerEvents, RunnerCommandJournal, RunnerEventJournal } from "../../runner/journals.ts";
import { clearStableRunnerSnapshotCache, KernelSessionService, onRunnerApprovalRequested, onRunnerTurnTerminal, readStableRunnerSnapshot, shellQuote, SESSION_STATE_CACHE_LIMIT } from "./service.ts";
import { cfg } from "../../util.ts";
import { createBreaker } from "../../heartbeat-breaker.ts";
import { inputForRunner, KernelSessionPolicyError, projectRunnerEvent, PROVIDER_CAPABILITIES, RunnerAgentStateProjector, RunnerSessionConsumer, validateDirectoryGrant } from "./runner-consumer.ts";
import { CLAUDE_PROVIDER_CAPABILITIES } from "../../providers/claude-code/protocol.ts";
import { PI_PROVIDER_CAPABILITIES } from "../../providers/pi/protocol.ts";
import { RunnerServer, type RunnerProvider } from "../../runner/server.ts";
import { pruneBridgeCommands, SessionRunnerBridgeStore } from "./bridge-store.ts";
import { createSessionService, SESSION_SERVICE_CACHE_LIMIT } from "../../session-service.ts";
import { parseQueued, SessionInputQueueStore } from "./input-queue.ts";
import { readInitialHistorySnapshot, writeInitialHistory } from "./initial-history.ts";

function persistTestDispatch(root: string, body: any): void {
  const { schemaVersion: _schema, acceptedAt: _at, kind: _kind, inputRef: _inputRef, inputSha256: _sha, inputBytes: _bytes, ...identity } = new RunnerCommandJournal(root).accept(body).record;
  new RunnerEventJournal(root).append({ ...identity, type: "dispatching", eventId: `dispatch:${identity.commandId}`, at: new Date().toISOString() });
}

const roots: string[] = [];
const fresh = () => { const root = mkdtempSync(join(tmpdir(), "ownward-kernel-session-")); roots.push(root); return root; };
// 新 Codex 会话没指定型号时跟随 $CODEX_HOME/config.toml（defaultCodexModel）。钉一个空的 CODEX_HOME，
// 别吃跑测试这台机器的 ~/.codex——不然「默认型号」断言在配了 gpt-6-astra 的机器上红、别处绿（SELF.md 守则 6）
const savedCodexHome = process.env.CODEX_HOME, isolatedCodexHome = mkdtempSync(join(tmpdir(), "ownward-codex-home-"));
beforeAll(() => { process.env.CODEX_HOME = isolatedCodexHome; });
afterAll(() => { if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome; rmSync(isolatedCodexHome, { recursive: true, force: true }); });

afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
function seed(root: string, providerId: "claude" | "codex" | "codebuddy" | "pi" = "claude") {
  const cwd = join(root, "repo"); mkdirSync(cwd);
  const session = new SessionRepository(root).reserve({ taskId: "task", providerId, cwd });
  return { cwd, session };
}

describe("Kernel SessionService migration modes", () => {
  test("state, states, refreshHistory and restart share the same public handoff projection",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const first=repo.reserve({taskId:"task",providerId:"claude",cwd});writeInitialHistory(root,{sessionId:first.id,providerId:"claude",nativeRef:"old",messages:[{role:"user",text:"visible old",ts:"2026-08-01T00:00:00.000Z"}]});const current=repo.handoff({taskId:"task",expectedSessionId:first.id,providerId:"codex",reason:"switch"}).current,bridge=new SessionRunnerBridgeStore(root),identity={commandId:"internal-command",runId:"internal-run"},input=JSON.stringify({text:"SECRET",images:[]});bridge.reserve({taskId:"task",sessionId:current.id,providerId:"codex",kind:"start-run",serializedInput:input,clientMutationId:"handoff:old:codex",identity});new RunnerCommandJournal(root).accept({...identity,kind:"start-run",sessionId:current.id,providerId:"codex",input});bridge.advance(identity.commandId,0,true);const service=new KernelSessionService(root),states=[await service.state("task"),(await service.states(["task"])).get("task")!,await service.refreshHistory("task"),await new KernelSessionService(root).state("task")];for(const state of states){expect(state.messages.map(m=>m.text)).toEqual(["visible old","已从 claude 接力到 codex：switch"]);expect(JSON.stringify(state)).not.toContain("SECRET");expect(JSON.stringify(state)).not.toContain("command:");}});
  test("internal bootstrap filtering uses command identity and preserves a real user input with the same acceptedAt",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"claude",cwd});const current=repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex"}).current,at="2026-08-25T00:00:00.000Z",journal=new RunnerCommandJournal(root),bridge=new SessionRunnerBridgeStore(root);for(const [commandId,text,internal] of [["bootstrap-command","SECRET",true],["real-command","REAL USER",false]] as const){journal.accept({commandId,runId:`${commandId}-run`,kind:"start-run",sessionId:current.id,providerId:"codex",input:JSON.stringify({text,images:[]})},at);if(internal){bridge.reserve({taskId:"task",sessionId:current.id,providerId:"codex",kind:"start-run",serializedInput:JSON.stringify({text,images:[]}),clientMutationId:"handoff:old:codex",identity:{commandId,runId:`${commandId}-run`}});bridge.advance(commandId,0,true);}}const state=await new KernelSessionService(root).state("task");expect(state.messages.filter(m=>m.role==="user").map(m=>m.text)).toEqual(["REAL USER"]);expect(JSON.stringify(state)).not.toContain("SECRET");});
  test("three-provider handoff chain projects identically for state, states and restart without exposing bootstrap input",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const first=repo.reserve({taskId:"task",providerId:"claude",cwd});writeInitialHistory(root,{sessionId:first.id,providerId:"claude",nativeRef:"bootstrap",messages:[{role:"user",text:"goal",ts:"2026-08-01T00:00:00.000Z"}]});const second=repo.handoff({taskId:"task",expectedSessionId:first.id,providerId:"codex",reason:"quota"}).current;writeInitialHistory(root,{sessionId:second.id,providerId:"codex",nativeRef:"bootstrap",messages:[{role:"assistant",text:"middle",ts:"2026-08-01T00:01:00.000Z"}]});const third=repo.handoff({taskId:"task",expectedSessionId:second.id,providerId:"codebuddy",reason:"fallback"}).current;writeInitialHistory(root,{sessionId:third.id,providerId:"codebuddy",nativeRef:"bootstrap",messages:[{role:"assistant",text:"current",ts:"2026-08-01T00:02:00.000Z"}]});const bridge=new SessionRunnerBridgeStore(root),identity={commandId:"handoff-bootstrap",runId:"handoff-run"};bridge.reserve({taskId:"task",sessionId:third.id,providerId:"codebuddy",kind:"start-run",serializedInput:JSON.stringify({text:"SECRET TRANSCRIPT",images:[]}),clientMutationId:`handoff:${second.id}:codebuddy`,identity});new RunnerCommandJournal(root).accept({...identity,kind:"start-run",sessionId:third.id,providerId:"codebuddy",input:JSON.stringify({text:"SECRET TRANSCRIPT",images:[]})});bridge.advance("handoff-bootstrap",0,true);const service=new KernelSessionService(root),single=await service.state("task"),batch=(await service.states(["task"])).get("task")!,restarted=await new KernelSessionService(root).state("task");for(const state of[single,batch,restarted]){expect(state.messages.map(m=>m.text)).toEqual(["goal","已从 claude 接力到 codex：quota","middle","已从 codex 接力到 codebuddy：fallback","current"]);expect(JSON.stringify(state)).not.toContain("SECRET TRANSCRIPT");expect(state.providerId).toBe("codebuddy");
      // 谱系：链上三条按时间序，前两条标注接力时刻与原因，只有最后一条 current；还没绑 nativeRef 的如实给 null 而不是编命令
      expect(state.lineage!.map(e=>[e.sessionId,e.providerId,e.current,e.reason??null,e.nativeRef,e.resume])).toEqual([[first.id,"claude",false,"quota",null,null],[second.id,"codex",false,"fallback",null,null],[third.id,"codebuddy",true,null,null,null]]);expect(state.lineage![0].handedOffAt).toBe(second.handoff!.at);expect(state.lineage![2].handedOffAt).toBeUndefined();}});
  test("lineage carries each predecessor's native ref and a provider-specific resume command, including refs rotated by /new",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const first=repo.reserve({taskId:"task",providerId:"claude",cwd,model:"opus",effort:"high"});repo.bind({taskId:"task",providerId:"claude",nativeRef:"claude-old",cwd,control:"ownward"});repo.clearNativeRef(first.id);repo.bind({taskId:"task",providerId:"claude",nativeRef:"claude-new",cwd,control:"ownward"});repo.handoff({taskId:"task",expectedSessionId:first.id,providerId:"codex",model:"gpt-5.6-sol",effort:"low",reason:"limit"});repo.bind({taskId:"task",providerId:"codex",nativeRef:"019ffae9-ad07-7ef0-ab0a-761b9a426650",cwd,control:"ownward"});const state=await new KernelSessionService(root).state("task"),[claude,codex]=state.lineage!;
    expect(claude).toMatchObject({providerId:"claude",model:"opus",effort:"high",nativeRef:"claude-new",current:false,reason:"limit",cwd});expect(claude.resume!.cmd).toBe(`cd ${shellQuote(cwd)} && claude --resume 'claude-new'`);expect(claude.previousRefs!.map(r=>[r.nativeRef,r.resume.cmd])).toEqual([["claude-old",`cd ${shellQuote(cwd)} && claude --resume 'claude-old'`]]);
    expect(codex).toMatchObject({providerId:"codex",model:"gpt-5.6-sol",effort:"low",nativeRef:"019ffae9-ad07-7ef0-ab0a-761b9a426650",current:true});expect(codex.resume!.cmd).toContain("codex");expect(codex.resume!.cmd).toContain("019ffae9-ad07-7ef0-ab0a-761b9a426650");expect(codex.resume).toEqual(state.resume);});
  test("initial history normalizes legacy roles, quarantines malformed snapshots, and permits nativeRef rotation",()=>{const root=fresh();writeInitialHistory(root,{sessionId:"history",providerId:"claude",nativeRef:"old",messages:[{role:"thinking",text:"reason",ts:"2026-08-01T00:00:00Z"}]});expect(readInitialHistorySnapshot(root,"history")?.messages).toMatchObject([{role:"assistant",text:"reason"}]);writeInitialHistory(root,{sessionId:"history",providerId:"claude",nativeRef:"new",messages:[{role:"assistant",text:"answer",ts:"2026-08-01T00:00:01Z"}]});expect(readInitialHistorySnapshot(root,"history")?.nativeRef).toBe("new");writeFileSync(join(root,"session-history/broken.json"),"{");expect(readInitialHistorySnapshot(root,"broken")).toBeNull();expect(existsSync(join(root,"session-history/broken.json"))).toBeFalse();});
  test("composition root caches service instances per dataRoot and granted roots",()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).bind({taskId:"cache",providerId:"claude",nativeRef:"native",cwd});const a=createSessionService("cache",[root],root),b=createSessionService("cache",[root],root);expect(a).toBe(b);});
  test("composition root cache is bounded and evicts the least recently used service",()=>{const firstRoot=fresh(),cwd=join(firstRoot,"repo");mkdirSync(cwd);new SessionRepository(firstRoot).bind({taskId:"cache-lru",providerId:"claude",nativeRef:"native",cwd});const first=createSessionService("cache-lru",[firstRoot],firstRoot);for(let i=0;i<SESSION_SERVICE_CACHE_LIMIT;i++){const root=fresh(),dir=join(root,"repo");mkdirSync(dir);new SessionRepository(root).bind({taskId:`cache-${i}`,providerId:"claude",nativeRef:`native-${i}`,cwd:dir});createSessionService(`cache-${i}`,[root],root);}expect(createSessionService("cache-lru",[firstRoot],firstRoot)).not.toBe(first);});
  test("per-service state cache is bounded and disposable",async()=>{const root=fresh(),repo=new SessionRepository(root),service=new KernelSessionService(root);for(let i=0;i<SESSION_STATE_CACHE_LIMIT+8;i++){const cwd=join(root,`repo-${i}`);mkdirSync(cwd);repo.reserve({taskId:`state-${i}`,providerId:"claude",cwd});await service.state(`state-${i}`);}expect(service.cacheSizeForTest()).toBe(SESSION_STATE_CACHE_LIMIT);service.dispose();expect(service.cacheSizeForTest()).toBe(0);});
  test("per-session signature: appends to another session keep the cache; same-session appends only apply the new events", async () => {
    const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root);repo.reserve({taskId:"inc-a",providerId:"claude",cwd});repo.reserve({taskId:"inc-b",providerId:"claude",cwd});
    const commands=new RunnerCommandJournal(root),events=new RunnerEventJournal(root),service=new KernelSessionService(root);
    const turn=(session:string,n:number)=>{const c=commands.accept({commandId:`${session}-c${n}`,kind:"start-run",runId:`${session}-r${n}`,sessionId:session,providerId:"claude",input:JSON.stringify({text:`q${n}`})},`2026-09-13T00:00:0${n}.000Z`).record;events.append({eventId:`${session}-s${n}`,type:"started",at:`2026-09-13T00:00:0${n}.100Z`,commandId:c.commandId,runId:c.runId,sessionId:session,providerId:"claude"});events.append({eventId:`${session}-m${n}`,type:"message-completed",at:`2026-09-13T00:00:0${n}.500Z`,commandId:c.commandId,runId:c.runId,sessionId:session,providerId:"claude",payload:JSON.stringify({role:"assistant",text:`a${n}`})});};
    turn("inc-a",1);turn("inc-b",1);
    const a1=await service.state("inc-a");expect(a1.messages.map((m:any)=>m.text)).toEqual(["q1","a1"]);expect(service.projectionStatsForTest().rebuilds).toBe(1);
    // 另一个会话追加：inc-a 的签名不变，缓存直接命中，不重建也不增量
    turn("inc-b",2);await service.state("inc-a");expect(service.projectionStatsForTest().rebuilds).toBe(1);
    // 自己追加一轮：同一个投影器只 apply 新事件（rebuilds 不涨），消息完整
    turn("inc-a",2);const a2=await service.state("inc-a");expect(a2.messages.map((m:any)=>m.text)).toEqual(["q1","a1","q2","a2"]);expect(service.projectionStatsForTest().rebuilds).toBe(1);
    // 初始历史落盘（历史指纹变）→ 必须整个重建，且历史排在前面
    writeInitialHistory(root,{sessionId:"inc-a",providerId:"claude",nativeRef:"native-inc-a",messages:[{role:"user",text:"h0",ts:"2026-09-12T00:00:00.000Z"}]});
    const a3=await service.state("inc-a");expect(a3.messages.map((m:any)=>m.text)).toEqual(["h0","q1","a1","q2","a2"]);expect(service.projectionStatsForTest().rebuilds).toBe(2);
    // 索引投影：签名相同即可跳过；不截断、不问 runner
    const view=service.projectForIndex("inc-a")!;expect(view.state.messages.length).toBe(5);expect(service.projectForIndex("inc-a")!.signature).toBe(view.signature);expect(service.indexSignature("inc-a")).toBe(view.signature);
    turn("inc-a",3);expect(service.indexSignature("inc-a")).not.toBe(view.signature);
  });
  test("/new 之后的历史重置同样截断归档：重置点在热 journal、在归档、或整段被归档，都只看到重置之后的对话", async () => {
    const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root);repo.reserve({taskId:"reset-arc",providerId:"claude",cwd});
    const commands=new RunnerCommandJournal(root),events=new RunnerEventJournal(root),service=new KernelSessionService(root);
    const turn=(n:number,day:string)=>{const c=commands.accept({commandId:`c${n}`,kind:"start-run",runId:`r${n}`,sessionId:"reset-arc",providerId:"claude",input:JSON.stringify({text:`q${n}`})},`${day}T00:00:00.000Z`).record;events.append({eventId:`s${n}`,type:"started",at:`${day}T00:00:00.100Z`,commandId:c.commandId,runId:c.runId,sessionId:"reset-arc",providerId:"claude"});events.append({eventId:`m${n}`,type:"message-completed",at:`${day}T00:00:01.000Z`,commandId:c.commandId,runId:c.runId,sessionId:"reset-arc",providerId:"claude",payload:JSON.stringify({role:"assistant",text:`a${n}`})});events.append({eventId:`d${n}`,type:"completed",at:`${day}T00:00:02.000Z`,commandId:c.commandId,runId:c.runId,sessionId:"reset-arc",providerId:"claude"});};
    turn(1,"2026-01-01");
    const reset=commands.accept({commandId:"reset",kind:"new-session",runId:"r-reset",sessionId:"reset-arc",providerId:"claude",input:"{}"},"2026-01-02T00:00:00.000Z").record;repo.beginHistoryReset("reset-arc","reset");
    events.append({eventId:"reset-s",type:"started",at:"2026-01-02T00:00:00.100Z",commandId:reset.commandId,runId:reset.runId,sessionId:"reset-arc",providerId:"claude"});events.append({eventId:"reset-d",type:"completed",at:"2026-01-02T00:00:01.000Z",commandId:reset.commandId,runId:reset.runId,sessionId:"reset-arc",providerId:"claude"});repo.finishHistoryReset("reset-arc","reset",true);
    turn(2,"2026-01-03");
    const texts=async()=>(await service.state("reset-arc")).messages.map((m:any)=>m.text);
    expect(await texts()).toEqual(["q2","a2"]);                                                   // 重置点在热 journal
    expect(archiveRunnerEvents(root,{retentionDays:1,now:new Date("2026-01-02T12:00:00.000Z")}).sessions).toEqual(["reset-arc"]);   // 只归档 turn1
    expect(await texts()).toEqual(["q2","a2"]);                                                   // 归档里的重置前对话不能复活
    expect(archiveRunnerEvents(root,{retentionDays:1,now:new Date("2026-01-10T00:00:00.000Z")}).archived).toBeGreaterThan(0);          // 重置点和 turn2 也进归档
    expect(await texts()).toEqual(["q2","a2"]);                                                   // 重置点在归档：归档按它截断，热 journal 为空
    expect(service.projectionStatsForTest().rebuilds).toBe(3);                                    // 归档文件每变一次重建一次
  });
  test("batch state snapshot retries when Runner appends between read and signature",()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).reserve({taskId:"snapshot",providerId:"claude",cwd});const commands=new RunnerCommandJournal(root),events=new RunnerEventJournal(root),command=commands.accept({commandId:"snapshot-command",kind:"start-run",runId:"snapshot-run",sessionId:"snapshot",providerId:"claude",input:"{}"}).record;events.append({eventId:"snapshot-started",type:"started",at:"2026-08-17T00:00:00.000Z",commandId:command.commandId,runId:command.runId,sessionId:"snapshot",providerId:"claude"});let appended=false;const snapshot=readStableRunnerSnapshot(root,()=>{if(appended)return;appended=true;events.append({eventId:"snapshot-message",type:"message-completed",at:"2026-08-17T00:00:00.001Z",commandId:command.commandId,runId:command.runId,sessionId:"snapshot",providerId:"claude",payload:JSON.stringify({text:"fresh"})});});expect(snapshot.events.map(event=>event.eventId)).toContain("snapshot-message");expect(snapshot.signature).toContain("events:2");});
  test("resume shell arguments use single-quote escaping", () => { expect(shellQuote("a'b$`c")).toBe("'a'\"'\"'b$`c'"); });
  test("runner state uses the shared interactive Codex resume command",async()=>{const root=fresh(),cwd=join(root,"repo"),a="00000000-0000-4000-8000-000000000011",b="00000000-0000-4000-8000-000000000012";mkdirSync(cwd);new SessionRepository(root).bind({taskId:"default",providerId:"codex",nativeRef:a,providerHome:"codex",cwd});new SessionRepository(root).bind({taskId:"alternate",providerId:"codex",nativeRef:b,providerHome:"codex-alt",cwd});const service=new KernelSessionService(root);expect((await service.state("default")).resume?.cmd).toBe(`cd '${cwd}' && codex resume '${a}'`);expect((await service.state("alternate")).resume?.cmd).toBe(`cd '${cwd}' && CODEX_HOME="$HOME/.codex-alt" codex resume '${b}'`);});
  test("runner state uses CodeBuddy rather than Codex for CodeBuddy resume",async()=>{const root=fresh(),cwd=join(root,"repo"),nativeRef="codebuddy-session";mkdirSync(cwd);new SessionRepository(root).bind({taskId:"codebuddy",providerId:"codebuddy",nativeRef,cwd});const resume=(await new KernelSessionService(root).state("codebuddy")).resume;expect(resume).toEqual({id:nativeRef,tool:"codebuddy",cmd:`cd '${cwd}' && codebuddy --resume '${nativeRef}'`});});

  test("create/adopt return stable DTO and enforce Kernel cwd grants", async () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd); const consumer: any = { readHistory: async () => [{ role: "system", text: "history" }] }; const service = new KernelSessionService(root, {}, consumer);
    const created = await service.create({ taskId: "task", providerId: "claude", cwd }, { roots: [root], access: "workspace" });
    expect(created).toEqual({ id: "task", providerId: "claude", nativeRef: null, cwd: realpathSync(cwd), control: "ownward", recoverable: false, taskIds: ["task"], operability: "active" });
    const adopted = await service.adopt({ taskId: "task", providerId: "claude", nativeRef: "native-1", cwd }, { roots: [root], access: "workspace" });
    expect(adopted).toMatchObject({ id: "task", nativeRef: "native-1", recoverable: true });
    await expect(service.create({ taskId: "bad", providerId: "claude", cwd: fresh() }, { roots: [root], access: "workspace" })).rejects.toMatchObject({ code: "SESSION_CWD_NOT_GRANTED" });
  });

  test("archived orphan is explicitly read-only while native ref and copied history remain visible",async()=>{
    const root=fresh(),cwd=join(root,"gone"),stamp="2026-08-17T00:00:00.000Z";mkdirSync(cwd,{recursive:true});mkdirSync(join(root,"kernel"));
    writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify({schemaVersion:1,sessions:[{id:"archived",providerId:"claude",nativeRef:"native-kept",previousRefs:[],cwd,control:"external",taskIds:[],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp,archive:{state:"orphaned-task-link",originalTaskRefs:["missing-task"],migrationId:"stage6-kernel-sessions-v1",reason:"task-record-missing",sourceAggregateSha256:"a".repeat(64)}}]}));
    writeInitialHistory(root,{status:"ok",sessionId:"archived",providerId:"claude",nativeRef:"native-kept",messages:[{role:"assistant",text:"history kept",ts:stamp}]});
    let historyReads=0;const runner:any={readHistory:async()=>{historyReads++;throw new Error("must not read provider")},submit:async()=>{throw new Error("must not mutate")}},service=new KernelSessionService(root,{roots:[root]},runner);
    expect(await service.state("archived")).toMatchObject({messages:[{text:"history kept"}],resume:null,alive:false,operability:"read-only",archiveState:"orphaned-task-link"});
    expect((await service.states(["archived"])).get("archived")).toMatchObject({messages:[{text:"history kept"}],operability:"read-only"});expect(historyReads).toBe(0);
    await expect(service.refreshHistory("archived")).rejects.toMatchObject({code:"SESSION_ARCHIVED_READ_ONLY"});expect(historyReads).toBe(0);
    const mutations=[()=>service.send("archived",{text:"x"}),()=>service.resume("archived",{text:"x"}),()=>service.interrupt("archived"),()=>service.respondApproval("archived","request",{allow:true}),()=>service.addDirectory("archived",root),()=>service.acquireControl("archived","ownward"),()=>service.setAccess("archived","workspace"),()=>service.newSession("archived")];
    for(const mutation of mutations)await expect(mutation()).rejects.toMatchObject({code:"SESSION_ARCHIVED_READ_ONLY"});
  });

  test("archived state without a local initial-history snapshot is unavailable without Provider fallback or disk writes",async()=>{const root=fresh(),cwd=join(root,"gone"),stamp="2026-08-17T00:00:00.000Z";mkdirSync(cwd,{recursive:true});mkdirSync(join(root,"kernel"));writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify({schemaVersion:1,sessions:[{id:"archived",providerId:"claude",nativeRef:"native",previousRefs:[],cwd,control:"external",taskIds:[],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp,archive:{state:"orphaned-task-link",originalTaskRefs:["missing"],migrationId:"stage6-kernel-sessions-v1",reason:"task-record-missing",sourceAggregateSha256:"a".repeat(64)}}]}));let reads=0;const service=new KernelSessionService(root,{}, {readHistory:async()=>{reads++;return[]}} as any),state=await service.state("archived");expect(state).toMatchObject({stale:true,errorCode:"SESSION_ARCHIVED_HISTORY_UNAVAILABLE",operability:"read-only"});expect(reads).toBe(0);expect(existsSync(join(root,"session-history"))).toBe(false);});

  test("Kernel validates model/effort and expands only granted Codex homes", async()=>{
    const root=fresh(),cwd=join(root,"repo"),home=join(root,".codex");mkdirSync(cwd);mkdirSync(home);const service=new KernelSessionService(root,{roots:[root]},{readHistory:async()=>[{role:"assistant",text:"history"}]} as any);
    await expect(service.create({taskId:"bad-model",providerId:"claude",cwd,model:"--inject"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    await expect(service.create({taskId:"bad-effort",providerId:"codex",cwd,effort:"extreme"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    await expect(service.create({taskId:"bad-claude-effort",providerId:"claude",cwd,effort:"minimal"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    await expect(service.create({taskId:"bad-codex-effort",providerId:"codex",cwd,effort:"minimal"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    await expect(service.create({taskId:"bad-luna-ultra",providerId:"codex",cwd,model:"gpt-5.6-luna",effort:"ultra"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    await expect(service.create({taskId:"unknown-with-effort",providerId:"codex",cwd,model:"gpt-explicit",effort:"high"},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    const defaultCodex=await service.create({taskId:"default-codex",providerId:"codex",cwd,effort:"max"},{roots:[root],access:"workspace"});expect(defaultCodex).toMatchObject({model:"gpt-5.6-sol",effort:"max"});expect(await service.state(defaultCodex.id)).toMatchObject({model:"gpt-5.6-sol",effort:"max"});
    // CLI 自己配了默认型号：没指定型号的新会话跟着它走（换一个 CODEX_HOME 目录，避开上面那次读取的 2s 缓存）
    const cliHome=mkdtempSync(join(tmpdir(),"ownward-codex-cli-"));roots.push(cliHome);writeFileSync(join(cliHome,"config.toml"),'model = "gpt-5.6-terra"\nmodel_reasoning_effort = "high"\n[sandbox_workspace_write]\nmodel = "gpt-5.5"\n');
    process.env.CODEX_HOME=cliHome;try{const followCli=await service.create({taskId:"cli-default-codex",providerId:"codex",cwd},{roots:[root],access:"workspace"});expect(followCli).toMatchObject({model:"gpt-5.6-terra"});expect(followCli.effort).toBeUndefined();}finally{process.env.CODEX_HOME=isolatedCodexHome;}
    const ultraCodex=await service.create({taskId:"ultra-codex",providerId:"codex",cwd,model:"gpt-5.6-terra",effort:"ultra"},{roots:[root],access:"workspace"});expect(ultraCodex).toMatchObject({model:"gpt-5.6-terra",effort:"ultra"});
    const explicitCodex=await service.create({taskId:"explicit-codex",providerId:"codex",cwd,model:"gpt-explicit"},{roots:[root],access:"workspace"});expect(explicitCodex).toMatchObject({model:"gpt-explicit"});expect(explicitCodex.effort).toBeUndefined();
    const deepClaude=await service.create({taskId:"deep-claude",providerId:"claude",cwd,effort:"max"},{roots:[root],access:"workspace"});expect(deepClaude).toMatchObject({effort:"max"});expect(deepClaude.model).toBeUndefined();
    const adopted=await service.adopt({taskId:"codex-home",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000001",providerHome:home,cwd},{roots:[root],access:"workspace"});expect(new SessionRepository(root).getById(adopted.id)?.providerHome).toBe(realpathSync(home));
    await expect(service.adopt({taskId:"outside",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000002",providerHome:tmpdir(),cwd},{roots:[root],access:"workspace"})).rejects.toMatchObject({code:"SESSION_CWD_NOT_GRANTED"});
  });

  test("same-provider model/effort change reconfigures in place (no successor, native ref kept) while identical options stay rejected",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"codex",cwd,model:"gpt-5.6-sol",effort:"low"});repo.bind({taskId:"task",providerId:"codex",nativeRef:"019ffae9-ad07-7ef0-ab0a-761b9a426650",cwd,control:"ownward"});const seen:string[]=[],provider:RunnerProvider={async *execute(command,input){seen.push(`${command.kind}:${input}`);yield{eventId:`${command.commandId}:started`,type:"started",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};yield{eventId:`${command.commandId}:done`,type:"completed",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};}},server=new RunnerServer(root,()=>provider);server.start();try{const service=new KernelSessionService(root,{roots:[root]});await expect(service.handoff("task",{providerId:"codex",model:"gpt-5.6-sol",effort:"low"})).rejects.toMatchObject({code:"SESSION_HANDOFF_SAME_PROVIDER"});await expect(service.reconfigure("task",{effort:"low"})).rejects.toMatchObject({code:"SESSION_RECONFIGURE_NOOP"});await expect(service.reconfigure("task",{model:"gpt-5.5",effort:"ultra"})).rejects.toMatchObject({code:"PROVIDER_INPUT_INVALID"});
    const result=await service.handoff("task",{providerId:"codex",effort:"xhigh"}),current=new SessionRepository(root).getByTaskId("task")!;expect(result).toMatchObject({queued:false,sessionId:original.id,providerId:"codex",inPlace:true});expect(current).toMatchObject({id:original.id,model:"gpt-5.6-sol",effort:"xhigh",nativeRef:"019ffae9-ad07-7ef0-ab0a-761b9a426650"});expect(current.handoff).toBeUndefined();expect(new SessionRepository(root).list()).toHaveLength(1);
    // 只下发真正变化的键；Provider 收到的是 set-options 而不是新会话首轮
    expect(seen).toEqual(['set-options:{"effort":"xhigh"}']);
    const direct=await service.reconfigure("task",{model:"gpt-6-astra"});expect(direct).toMatchObject({sessionId:original.id,providerId:"codex",model:"gpt-6-astra",effort:"xhigh"});expect(new SessionRepository(root).getByTaskId("task")).toMatchObject({model:"gpt-6-astra",effort:"xhigh"});expect(seen.at(-1)).toBe('set-options:{"model":"gpt-6-astra"}');
    const state=await service.state("task");expect(state).toMatchObject({model:"gpt-6-astra",effort:"xhigh"});expect(state.handoff).toBeUndefined();expect(state.messages.some(message=>message.name==="handoff")).toBeFalse();}finally{server.stop();}});
  test("reconfigure definite Runner failure leaves persisted options unchanged; observing control and pending approvals are refused",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);repo.reserve({taskId:"cfg",providerId:"claude",cwd,model:"sonnet",effort:"medium"});const success:any={require(){},submit:async(_task:any,_session:any,_kind:any,_input:any,identity:any)=>identity,waitTerminal:async()=>[],syncCommand:async()=>[]};const failed:any={...success,waitTerminal:async()=>{throw Object.assign(new Error("definite"),{code:"RUNNER_CONTROL_FAILED",outcomeUnknown:false});}};await expect(new KernelSessionService(root,{roots:[root]},failed).reconfigure("cfg",{model:"opus"})).rejects.toThrow("definite");expect(new SessionRepository(root).getByTaskId("cfg")).toMatchObject({model:"sonnet",effort:"medium"});
    const service=new KernelSessionService(root,{roots:[root]},success);await service.reconfigure("cfg",{model:"opus",effort:"high"});expect(new SessionRepository(root).getByTaskId("cfg")).toMatchObject({model:"opus",effort:"high"});
    repo.setControl("cfg","observing");await expect(service.reconfigure("cfg",{model:"haiku"})).rejects.toMatchObject({code:"SESSION_CONTROL_REQUIRED"});expect(new SessionRepository(root).getByTaskId("cfg")?.model).toBe("opus");});

  test("concurrent handoffs CAS the same predecessor and submit exactly one successor",async()=>{
    const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"claude",cwd});let active=0,maxActive=0;const executed:string[]=[];
    const provider:RunnerProvider={async *execute(command){active++;maxActive=Math.max(maxActive,active);executed.push(command.sessionId);try{yield{eventId:`${command.commandId}:started`,type:"started",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};await Bun.sleep(30);yield{eventId:`${command.commandId}:done`,type:"completed",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};}finally{active--;}}},server=new RunnerServer(root,()=>provider);server.start();
    try{const service=new KernelSessionService(root,{roots:[root]}),results=await Promise.allSettled([service.handoff("task",{providerId:"codex",reason:"first"}),service.handoff("task",{providerId:"codebuddy",reason:"second"})]);await Bun.sleep(80);expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);const rejected=results.find(result=>result.status==="rejected") as PromiseRejectedResult;expect(rejected.reason).toMatchObject({code:"SESSION_HANDOFF_STALE"});const sessions=new SessionRepository(root).list(),current=sessions.find(session=>session.taskIds.includes("task"))!;expect(current.handoff?.predecessorId).toBe(original.id);expect(sessions.filter(session=>session.handoff?.predecessorId===original.id)).toHaveLength(1);expect(sessions.filter(session=>session.taskIds.includes("task"))).toHaveLength(1);expect(new RunnerCommandJournal(root).readStrict()).toHaveLength(1);expect(executed).toEqual([current.id]);expect(maxActive).toBe(1);}finally{server.stop();}
  });

  test("definite handoff submit rejection abandons bridge before rollback and permits later writes",async()=>{
    const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"claude",cwd}),client:any={request:async()=>{throw Object.assign(new Error("rejected"),{code:"RUNNER_COMMAND_CONFLICT"});},close(){}};
    const service=new KernelSessionService(root,{roots:[root]},new RunnerSessionConsumer(root,()=>client,()=>"handoff-rejected"));
    await expect(service.handoff("task",{providerId:"codex"})).rejects.toMatchObject({code:"RUNNER_COMMAND_CONFLICT",outcomeUnknown:false});
    const command=new SessionRunnerBridgeStore(root).list().find(item=>item.errorCode==="RUNNER_COMMAND_CONFLICT")!;expect(command).toMatchObject({terminal:true,errorCode:"RUNNER_COMMAND_CONFLICT"});expect(new SessionRepository(root).getByTaskId("task")?.id).toBe(original.id);expect(repo.setControl("task","observing").control).toBe("observing");expect(repo.setControl("task","ownward").control).toBe("ownward");
  });

  test("handoff projection preserves complete chronological history",async()=>{
    const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);let current=repo.reserve({taskId:"task",providerId:"claude",cwd});writeInitialHistory(root,{sessionId:current.id,providerId:current.providerId,nativeRef:"history-0",messages:[{role:"user",text:"origin-message",ts:"2026-08-01T00:00:00.000Z"}]});
    const providers=["codex","codebuddy","claude"] as const;for(let i=1;i<=18;i++){const next=providers[(i-1)%providers.length]!;current=repo.handoff({taskId:"task",expectedSessionId:current.id,providerId:next,reason:`hop-${i}`}).current;writeInitialHistory(root,{sessionId:current.id,providerId:current.providerId,nativeRef:`history-${i}`,messages:[{role:"assistant",text:`message-${i}`,ts:`2026-08-01T00:${String(i).padStart(2,"0")}:00.000Z`}]});}
    const service=new KernelSessionService(root,{}),states=[await service.state("task"),(await service.states(["task"])).get("task")!,await new KernelSessionService(root,{}).state("task")];for(const state of states){expect(state.messages.some(message=>message.text==="origin-message")).toBeTrue();expect(state.messages.filter(message=>message.name==="handoff")).toHaveLength(18);expect(state.messages.some(message=>message.name==="history")).toBeFalse();}
    const bounded=repo.reserve({taskId:"bounded",providerId:"claude",cwd});writeInitialHistory(root,{sessionId:bounded.id,providerId:"claude",nativeRef:"bounded-history",messages:Array.from({length:250},(_,index)=>({role:"assistant" as const,text:`bounded-${index}-${"x".repeat(600)}`,ts:new Date(1700000000000+index).toISOString()}))});const state=await new KernelSessionService(root,{}).state("bounded");expect(state.messages).toHaveLength(250);expect(state.messages[0].text).toContain("bounded-0-");expect(state.messages.at(-1)?.text).toContain("bounded-249-");
    const large=repo.reserve({taskId:"large",providerId:"claude",cwd});const huge="y".repeat(130_000);writeInitialHistory(root,{sessionId:large.id,providerId:"claude",nativeRef:"large-history",messages:[{role:"user",text:huge,ts:"2026-08-02T00:00:00.000Z"}]});expect((await new KernelSessionService(root,{}).state("large")).messages[0].text).toBe(huge);
  });
  test("legacy non-UUID Codex row stays visible/read-only and survives legal repository mutations",async()=>{const root=fresh(),cwd=join(root,"repo"),stamp=new Date().toISOString(),alias="bad-alias",oldValid="00000000-0000-4000-8000-000000000077",bad={id:"bad",providerId:"codex",nativeRef:"not-a-uuid",previousRefs:[oldValid],cwd,control:"ownward",taskIds:["bad",alias],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp};mkdirSync(cwd);mkdirSync(join(root,"kernel"),{recursive:true});writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify({schemaVersion:1,sessions:[bad,{id:"healthy",providerId:"claude",nativeRef:"healthy-ref",previousRefs:[],cwd,control:"ownward",taskIds:["healthy"],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp}]}));writeInitialHistory(root,{sessionId:"bad",providerId:"codex",nativeRef:"not-a-uuid",messages:[{role:"assistant",text:"local history",ts:stamp}]});const repo=new SessionRepository(root);expect(repo.list().map(s=>s.id).sort()).toEqual(["bad","healthy"]);expect(repo.getByTaskId(alias)).toMatchObject({id:"bad",nativeRef:null,isolated:"invalid-codex-native-ref"});expect((await new KernelSessionService(root).state(alias))).toMatchObject({messages:[{text:"local history"}],operability:"read-only",errorCode:"SESSION_RECORD_UNOPERABLE"});repo.setControl("healthy","observing");repo.bind({taskId:"healthy",providerId:"claude",nativeRef:"healthy-new",cwd});repo.reserve({taskId:"new",providerId:"claude",cwd});for(const call of[()=>repo.reserve({taskId:alias,providerId:"codex" as const,cwd}),()=>repo.bind({taskId:"other",providerId:"codex" as const,nativeRef:oldValid,cwd}),()=>repo.clearNativeRef("bad")])expect(call).toThrow("SESSION_RECORD_UNOPERABLE");const rows=JSON.parse(readFileSync(join(root,"kernel/sessions.json"),"utf8")).sessions;expect(rows.find((row:any)=>row.id==="bad")).toEqual(bad);expect(new SessionRepository(root).getByTaskId("healthy")).toMatchObject({control:"observing",nativeRef:"healthy-new"});expect(new SessionRepository(root).getDiagnostics()).toEqual([{key:"bad",reason:"legacy-codex-native-ref-invalid-read-only-skipped"}]);});

  test("adopt durably binds identity then copy-forwards initial history idempotently", async () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd); let reads = 0;
    const consumer: any = { readHistory: async () => { reads++; return [{ role: "user", text: "old question", ts: "2026-08-01T00:00:00Z" }, { role: "assistant", text: "old answer", ts: "2026-08-01T00:00:01Z" }]; } };
    const service = new KernelSessionService(root, {}, consumer);
    await service.adopt({ taskId: "task", providerId: "claude", nativeRef: "native-history", cwd }, { roots: [root], access: "workspace" });
    await service.adopt({ taskId: "task", providerId: "claude", nativeRef: "native-history", cwd }, { roots: [root], access: "workspace" });
    expect(reads).toBe(1); expect((await service.state("task")).messages).toEqual([{ role: "user", text: "old question", ts: "2026-08-01T00:00:00Z" }, { role: "assistant", text: "old answer", ts: "2026-08-01T00:00:01Z" }]);
    expect(JSON.parse(readFileSync(join(root, "session-history/task.json"), "utf8"))).toMatchObject({ schemaVersion: 2, status: "ok", sessionId: "task", nativeRef: "native-history" });
  });

  test("adopt history failure keeps durable identity and an explicit retry marker", async () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd); mkdirSync(join(root, "tasks")); writeFileSync(join(root, "tasks.json"), JSON.stringify([{ id: "legacy", mode: "claude-bg", cwd }])); writeFileSync(join(root, "tasks/legacy.session.json"), JSON.stringify({ toolSessionId: "old-ref", messages: [{ role: "assistant", text: "legacy visible" }] }));
    const consumer: any = { readHistory: async () => { throw Object.assign(new Error("bad transcript"), { code: "RUNNER_HISTORY_UNAVAILABLE" }); } };
    await new KernelSessionService(root, {}, consumer).adopt({ taskId: "new-task", providerId: "claude", nativeRef: "new-ref", cwd }, { roots: [root], access: "workspace" });
    expect(JSON.parse(readFileSync(join(root, "session-history/new-task.json"),"utf8"))).toMatchObject({status:"unavailable",nativeRef:"new-ref"}); expect(new SessionRepository(root).getByTaskId("new-task")?.nativeRef).toBe("new-ref"); expect(new SessionRepository(root).getByTaskId("legacy")).toBeNull();
  });

  test("opening an existing adopted session lazily copies history with bounded retry", async()=>{
    const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).bind({taskId:"legacy",providerId:"codex",nativeRef:"00000000-0000-4000-8000-000000000099",cwd});const store=JSON.parse(readFileSync(join(root,"kernel/sessions.json"),"utf8"));store.sessions[0].source="adopted";writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify(store));let reads=0;
    const consumer:any={readHistory:async()=>{reads++;return[{role:"assistant",text:"restored",ts:"2026-08-01T00:00:00Z"}]}};const service=new KernelSessionService(root,{},consumer);
    expect((await service.state("legacy")).messages[0]?.text).toBe("restored");expect((await service.state("legacy")).messages[0]?.text).toBe("restored");expect(reads).toBe(1);
    const brokenRoot=fresh(),brokenCwd=join(brokenRoot,"repo");mkdirSync(brokenCwd);new SessionRepository(brokenRoot).bind({taskId:"broken",providerId:"claude",nativeRef:"native-bad",cwd:brokenCwd});const brokenStore=JSON.parse(readFileSync(join(brokenRoot,"kernel/sessions.json"),"utf8"));brokenStore.sessions[0].source="adopted";writeFileSync(join(brokenRoot,"kernel/sessions.json"),JSON.stringify(brokenStore));let readsAfterEmpty=0;const broken:any={readHistory:async()=>++readsAfterEmpty===1?[]:[{role:"assistant",text:"arrived later"}]};const brokenService=new KernelSessionService(brokenRoot,{},broken);const first=await brokenService.state("broken"),deferred=await brokenService.state("broken"),second=await brokenService.refreshHistory("broken");expect(first.messages[0]).toMatchObject({role:"system"});expect(deferred.messages[0]).toMatchObject({role:"system"});expect(second.messages[0]?.text).toBe("arrived later");expect(readsAfterEmpty).toBe(2);expect(JSON.parse(readFileSync(join(brokenRoot,"session-history/broken.json"),"utf8"))).toMatchObject({status:"ok",messages:[{text:"arrived later"}]});
  });

  test("legacy durable Provider marker is unavailable and later real history replaces it",async()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).bind({taskId:"marked",providerId:"claude",nativeRef:"native-marker",cwd});const store=JSON.parse(readFileSync(join(root,"kernel/sessions.json"),"utf8"));store.sessions[0].source="adopted";writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify(store));mkdirSync(join(root,"session-history"));writeFileSync(join(root,"session-history/marked.json"),JSON.stringify({schemaVersion:1,sessionId:"marked",providerId:"claude",nativeRef:"native-marker",messages:[{role:"system",name:"history",text:"failed"}],copiedAt:"2026-08-01T00:00:00Z"}));const service=new KernelSessionService(root,{}, {readHistory:async()=>[{role:"assistant",text:"real"}]} as any);expect((await service.state("marked")).messages[0]?.text).toBe("real");expect(JSON.parse(readFileSync(join(root,"session-history/marked.json"),"utf8"))).toMatchObject({status:"ok",messages:[{text:"real"}]});});
  test("source=legacy session falls back to tasks/<id>.session.json sidecar when CLI native transcript was pruned",async()=>{
    const root=fresh(),cwd=join(root,"repo"),stamp="2026-08-14T00:00:00.000Z";
    mkdirSync(cwd,{recursive:true});mkdirSync(join(root,"kernel"),{recursive:true});mkdirSync(join(root,"tasks"),{recursive:true});
    writeFileSync(join(root,"kernel/sessions.json"),JSON.stringify({schemaVersion:1,sessions:[{id:"leg-1",providerId:"claude",nativeRef:"pruned-uuid",previousRefs:[],cwd,control:"ownward",taskIds:["leg-1"],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp,legacy:{metaFiles:["leg-1.session.json"]}}]}));
    writeFileSync(join(root,"tasks/leg-1.session.json"),JSON.stringify({toolSessionId:"pruned-uuid",messages:[{role:"user",text:"历史提问",ts:stamp},{role:"assistant",text:"历史回答",ts:stamp}]}));
    const degradedRunner:any={readHistory:async()=>[{role:"system",name:"history",text:"⚠️ Claude 历史读取失败：原生 transcript 不存在"}]};
    const state=await new KernelSessionService(root,{},degradedRunner).state("leg-1");
    expect(state.messages.map((m)=>([m.role,m.text]))).toEqual([["user","历史提问"],["assistant","历史回答"]]);
    expect(readInitialHistorySnapshot(root,"leg-1")).toMatchObject({status:"ok",messages:[{text:"历史提问"},{text:"历史回答"}]});
  });
  test("nativeRef rotation refreshes copied history and preserves the previous ref",async()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);repo.bind({taskId:"rotated",providerId:"claude",nativeRef:"native-A",cwd,source:"adopted"});writeInitialHistory(root,{sessionId:"rotated",providerId:"claude",nativeRef:"native-A",messages:[{role:"assistant",text:"history A"}]});repo.bind({taskId:"rotated",providerId:"claude",nativeRef:"native-B",cwd,source:"adopted"});const runner:any={readHistory:async(input:any)=>[{role:"assistant",text:`history ${input.nativeRef.at(-1)}`}]};const state=await new KernelSessionService(root,{},runner).state("rotated");expect(state.messages.map(message=>message.text)).toEqual(["history B"]);expect(readInitialHistorySnapshot(root,"rotated")?.nativeRef).toBe("native-B");expect(new SessionRepository(root).getByTaskId("rotated")?.previousRefs).toContain("native-A");});

  test("native first turn never copy-forwards transcript over Runner events",async()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root),session=repo.reserve({taskId:"native",providerId:"claude",cwd});let reads=0;const service=new KernelSessionService(root,{}, {readHistory:async()=>{reads++;return[{role:"assistant",text:"duplicate"}]}} as any);expect((await service.state(session.id)).messages).toEqual([]);expect(reads).toBe(0);});
  test("forced refresh cannot bypass the native initial-history guard",async()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const session=new SessionRepository(root).reserve({taskId:"native-refresh",providerId:"claude",cwd});let reads=0;const service=new KernelSessionService(root,{}, {readHistory:async()=>{reads++;return[{role:"assistant",text:"duplicate"}]}} as any);expect((await service.refreshHistory(session.id)).messages).toEqual([]);expect(reads).toBe(0);expect(existsSync(join(root,"session-history/native-refresh.json"))).toBeFalse();});

  test("successful new-session persists reset cursor and clears old history for Claude and Codex; failure preserves it",async()=>{for(const providerId of["claude","codex"] as const){const root=fresh(),cwd=join(root,"repo"),ref=providerId==="codex"?"00000000-0000-4000-8000-000000000088":"claude-old";mkdirSync(cwd);new SessionRepository(root).bind({taskId:"task",providerId,nativeRef:ref,cwd});writeInitialHistory(root,{sessionId:"task",providerId,nativeRef:ref,messages:[{role:"assistant",text:"old history"}]});const provider:RunnerProvider={async *execute(command){yield{eventId:`${command.commandId}:started`,type:"started",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};yield{eventId:`${command.commandId}:done`,type:"completed",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};}};const server=new RunnerServer(root,()=>provider);server.start();try{const service=new KernelSessionService(root,{roots:[root]});await service.newSession("task");const reset=new SessionRepository(root).getByTaskId("task")!;expect(reset).toMatchObject({nativeRef:null,recoverable:false});expect(reset.historyResetCommandId).toBeString();expect((await service.state("task")).messages).toEqual([]);expect((await new KernelSessionService(root,{}).state("task")).messages).toEqual([]);await service.send("task",{text:"fresh"});expect(new SessionRunnerBridgeStore(root).list("task").at(-1)?.kind).toBe("start-run");}finally{server.stop();}}
    const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).bind({taskId:"task",providerId:"claude",nativeRef:"keep-me",cwd});const failed:RunnerProvider={async *execute(command){yield{eventId:`${command.commandId}:failed`,type:"failed",reason:"provider_unavailable",at:new Date().toISOString(),commandId:command.commandId,runId:command.runId,sessionId:command.sessionId,providerId:command.providerId};}};const server=new RunnerServer(root,()=>failed);server.start();try{await expect(new KernelSessionService(root,{}).newSession("task")).rejects.toMatchObject({code:"RUNNER_CONTROL_FAILED"});expect(new SessionRepository(root).getByTaskId("task")?.nativeRef).toBe("keep-me");}finally{server.stop();}
  });
  test("reset command cursor hides older same-timestamp events and keeps later messages after restart",async()=>{
    const root=fresh(),cwd=join(root,"repo"),stamp="2026-08-17T00:00:00.000Z";
    mkdirSync(cwd);
    new SessionRepository(root).bind({taskId:"task",providerId:"claude",nativeRef:"old",cwd});
    const commands=new RunnerCommandJournal(root),events=new RunnerEventJournal(root);
    const add=(commandId:string,kind:any)=>commands.accept({commandId,kind,runId:`run-${commandId}`,sessionId:"task",providerId:"claude",input:kind==="new-session"?"{}":JSON.stringify({text:commandId})},stamp);
    const started=(commandId:string)=>events.append({eventId:`${commandId}-started`,type:"started",at:stamp,commandId,runId:`run-${commandId}`,sessionId:"task",providerId:"claude"});
    add("old","start-run");
    started("old");
    events.append({eventId:"old-message",type:"message-completed",at:stamp,commandId:"old",runId:"run-old",sessionId:"task",providerId:"claude",payload:JSON.stringify({text:"old"})});
    add("reset","new-session");
    started("reset");
    events.append({eventId:"reset-done",type:"completed",at:stamp,commandId:"reset",runId:"run-reset",sessionId:"task",providerId:"claude"});
    new SessionRepository(root).resetHistory("task","reset");
    add("fresh","start-run");
    started("fresh");
    events.append({eventId:"fresh-message",type:"message-completed",at:stamp,commandId:"fresh",runId:"run-fresh",sessionId:"task",providerId:"claude",payload:JSON.stringify({text:"fresh"})});
    expect((await new KernelSessionService(root,{}).state("task")).messages.map(message=>message.text)).toEqual(["fresh","fresh"]);
  });
  test("pending history reset fails writes closed and restart settles durable terminal exactly once",async()=>{for(const terminal of["completed","failed"] as const){const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);repo.bind({taskId:"task",providerId:"claude",nativeRef:"old-ref",cwd});const commands=new RunnerCommandJournal(root),events=new RunnerEventJournal(root),command=commands.accept({commandId:`reset-${terminal}`,kind:"new-session",runId:`run-${terminal}`,sessionId:"task",providerId:"claude",input:"{}"}).record;repo.beginHistoryReset("task",command.commandId);const service=new KernelSessionService(root,{});await expect(service.send("task",{text:"must not resume old"})).rejects.toMatchObject({code:"SESSION_HISTORY_RESET_PENDING"});events.append({eventId:`started-${terminal}`,type:"started",at:"2026-08-17T00:00:00.000Z",commandId:command.commandId,runId:command.runId,sessionId:"task",providerId:"claude"});events.append({eventId:`terminal-${terminal}`,type:terminal,at:"2026-08-17T00:00:00.001Z",commandId:command.commandId,runId:command.runId,sessionId:"task",providerId:"claude",...(terminal==="failed"?{reason:"provider_unavailable" as const}:{})});await new KernelSessionService(root,{}).state("task");const settled=new SessionRepository(root).getByTaskId("task")!;expect(settled.pendingHistoryReset).toBeUndefined();expect(settled.nativeRef).toBe(terminal==="completed"?null:"old-ref");expect(settled.historyResetCommandId).toBe(terminal==="completed"?command.commandId:undefined);await new KernelSessionService(root,{}).state("task");}});

  test("full access is granted at creation boundary", async () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
    const previous = cfg.architecture.allowFullAccess; cfg.architecture.allowFullAccess = false;
    try { await expect(new KernelSessionService(root).create({ taskId: "full", providerId: "claude", cwd }, { roots: [root], access: "full-access" })).rejects.toMatchObject({ code: "SESSION_ACCESS_NOT_GRANTED" }); }
    finally { cfg.architecture.allowFullAccess = previous; }
  });

  test("Runner submit produces one stable accepted Run and never guesses provider from task mode", async () => {
    const root = fresh(), { session } = seed(root, "codex"), calls: any[] = [];
    const fake: any = { request: async (_kind: string, body: any) => { calls.push(body); persistTestDispatch(root, body); return { kind: "accepted", body: { commandId: body.commandId } }; }, close() {} };
    const ids = ["command-1", "run-1"]; const consumer = new RunnerSessionConsumer(root, () => fake, () => ids.shift()!);
    expect(await consumer.submit("task", session, "start-run", { text: "x" })).toEqual({ commandId: "command-1", runId: "run-1" });
    expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ providerId: "codex", sessionId: session.id });
    expect(readRunJournalStrict(root).map((event) => event.type)).toEqual(["command-accepted"]);
  });

  test("Kernel accepted journal failure is a hard gate before Runner socket write", async () => {
    const root = fresh(), { session } = seed(root); appendFileSync(join(root, "runs.jsonl"), "not-json\n"); let calls = 0;
    const fake: any = { request: async () => { calls++; }, close() {} };
    await expect(new RunnerSessionConsumer(root, () => fake).submit("task", session, "start-run", { text: "x" })).rejects.toThrow();
    expect(calls).toBe(0);
  });

  test("daemon restart resumes strictly from persisted nativeRef/providerId", async () => {
    const root = fresh(), { cwd } = seed(root, "codex"); new SessionRepository(root).bind({ taskId: "task", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000001", cwd }); const calls: any[] = [];
    const fake: any = { request: async (_kind: string, body: any) => { calls.push(body); persistTestDispatch(root, body); return { kind: "accepted", body: { commandId: body.commandId } }; }, close() {} };
    const restarted = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => fake));
    await restarted.resume("task", { text: "continue" });
    expect(calls[0]).toMatchObject({ kind: "resume-run", providerId: "codex", sessionId: "task" });
    expect(JSON.parse(calls[0].input).nativeRef).toBe("00000000-0000-4000-8000-000000000001");
  });

  test("same pending turn reuses durable identity and consumer cursor reaches terminal across Service restart", async () => {
    const root = fresh(), { session } = seed(root), provider: RunnerProvider = { async *execute(command) { yield { eventId: `${command.commandId}:start`, type: "started", at: "2026-08-16T00:00:01.000Z", commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; yield { eventId: `${command.commandId}:native`, type: "session-updated", at: "2026-08-16T00:00:02.000Z", commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, nativeRef: "native-during-turn", payload: JSON.stringify({ nativeRef: "native-during-turn" }) }; await Bun.sleep(40); yield { eventId: `${command.commandId}:done`, type: "completed", at: "2026-08-16T00:00:03.000Z", commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; } };
    const server = new RunnerServer(root, () => provider); server.start();
    try { const firstService = new KernelSessionService(root, { roots: [session.cwd] }), first = await firstService.send("task", { text: "same", clientMutationId: "retry-1" }); await Bun.sleep(20); expect(new SessionRepository(root).getByTaskId("task")?.nativeRef).toBe("native-during-turn"); const retry = await new KernelSessionService(root, { roots: [session.cwd] }).send("task", { text: "same", clientMutationId: "retry-1" }); expect(retry).toEqual(first); await Bun.sleep(100); await new KernelSessionService(root, { roots: [session.cwd] }).resumePending(); const bridge = new SessionRunnerBridgeStore(root).list("task"); expect(bridge).toHaveLength(1); expect(bridge[0]).toMatchObject({ commandId: first.commandId, runId: first.runId, terminal: true, cursor: 4, clientMutationId: "retry-1" }); expect(readRunJournalStrict(root).filter((e) => e.type === "command-accepted")).toHaveLength(1); }
    finally { server.stop(); }
  });

  test("deterministic unknown outcome closes retry identity so the same text starts a new Run", async () => {
    const root = fresh(); seed(root); let executions = 0;
    const provider: RunnerProvider = { async *execute(command) { executions++; yield { eventId: `${command.commandId}:start`, type: "started", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; yield { eventId: `${command.commandId}:unknown`, type: "unknown-outcome", reason: "runner_lost_ownership", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; } };
    const server = new RunnerServer(root, () => provider); server.start();
    try {
      const service = new KernelSessionService(root, {}), first = await service.send("task", { text: "retry me" });
      for (let i = 0; i < 50 && !new SessionRunnerBridgeStore(root).list("task")[0]?.terminal; i++) await Bun.sleep(10);
      expect(new SessionRunnerBridgeStore(root).list("task")[0]?.terminal).toBe(true);
      const second = await service.send("task", { text: "retry me" });
      expect(second.commandId).not.toBe(first.commandId); expect(second.runId).not.toBe(first.runId);
      for (let i = 0; i < 50 && new SessionRunnerBridgeStore(root).list("task").filter((c) => c.terminal).length < 2; i++) await Bun.sleep(10);
      expect(executions).toBe(2); expect(readRunJournalStrict(root).filter((e) => e.type === "command-accepted")).toHaveLength(2);
    } finally { server.stop(); }
  });

  test("角色信封：首条消息里的记忆只给 Provider，会话里换成一行 system 提示，用户原话原样保留", async () => {
    const { wrapRoleContext } = await import("../../role-context.ts");
    const root = fresh(); seed(root);
    const text = wrapRoleContext({ id: "owner-x", name: "x Owner", projects: ["x"] }, "SECRET_ROLE_MEMORY") + "修登录页闪退";
    new RunnerCommandJournal(root).accept({ commandId: "role-cmd", kind: "start-run", runId: "role-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text, images: [] }) });
    new RunRepository(root).append({ schemaVersion: 1, eventId: "role-accepted", type: "command-accepted", at: "2026-10-14T00:00:00.000Z", commandId: "role-cmd", runId: "role-run", taskId: "task", sessionId: "task", providerId: "claude" });
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: JSON.stringify({ text, images: [] }), identity: { commandId: "role-cmd", runId: "role-run" } });
    const state = await new KernelSessionService(root, {}).state("task");
    expect(state.messages.map((m) => [m.role, m.text])).toEqual([["system", "已带上角色「x Owner」的记忆（项目：x）"], ["user", "修登录页闪退"]]);
    expect(state.messages[0].name).toBe("role");
    expect(JSON.stringify(state)).not.toContain("SECRET_ROLE_MEMORY");
  });

  test("角色信封后面没有正文：不出一条没有下文的「已带上角色记忆」提示", async () => {
    const { wrapRoleContext } = await import("../../role-context.ts");
    const root = fresh(); seed(root);
    const text = wrapRoleContext({ id: "owner-x", name: "x Owner", projects: ["x"] }, "SECRET_ROLE_MEMORY");
    new RunnerCommandJournal(root).accept({ commandId: "empty-cmd", kind: "start-run", runId: "empty-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text, images: [] }) });
    new RunRepository(root).append({ schemaVersion: 1, eventId: "empty-accepted", type: "command-accepted", at: "2026-10-14T00:00:00.000Z", commandId: "empty-cmd", runId: "empty-run", taskId: "task", sessionId: "task", providerId: "claude" });
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: JSON.stringify({ text, images: [] }), identity: { commandId: "empty-cmd", runId: "empty-run" } });
    const state = await new KernelSessionService(root, {}).state("task");
    expect(state.messages.filter((m) => m.name === "role")).toEqual([]);
    expect(JSON.stringify(state)).not.toContain("SECRET_ROLE_MEMORY");
  });

  test("接力换引擎时角色记忆跟着走：接力 prompt 带上首条消息里的信封，但会话里照样看不到记忆正文", async () => {
    const { wrapRoleContext } = await import("../../role-context.ts");
    const { wrapRoleSkill } = await import("../../skills/role-envelope.ts");
    const root = fresh(), cwd = join(root, "repo"), repo = new SessionRepository(root); mkdirSync(cwd);
    const original = repo.reserve({ taskId: "task", providerId: "claude", cwd });
    const text = wrapRoleContext({ id: "owner-x", name: "x Owner", projects: ["x"] }, "SECRET_ROLE_MEMORY")
      + wrapRoleSkill({ versionId: "v1", name: "fixture", markdown: "REVOKED_SKILL_CONTEXT" }) + "修登录页闪退";
    const input = JSON.stringify({ text, images: [] });
    const identity = { commandId: "first-cmd", runId: "first-run" }, bridge = new SessionRunnerBridgeStore(root);
    bridge.reserve({ taskId: "task", sessionId: original.id, providerId: "claude", kind: "start-run", serializedInput: input, identity });
    new RunnerCommandJournal(root).accept({ ...identity, kind: "start-run", sessionId: original.id, providerId: "claude", input });
    bridge.advance(identity.commandId, 0, true);
    const sent: string[] = [];
    const runner: any = { require() {}, submit: async (_task: any, _session: any, _kind: any, payload: any, id: any) => { sent.push(JSON.stringify(payload)); return id; }, waitTerminal: async () => [], syncCommand: async () => [] };
    const service = new KernelSessionService(root, { roots: [root] }, runner);
    await service.handoff("task", { providerId: "codex", reason: "switch" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("SECRET_ROLE_MEMORY");                    // 新 Provider 拿得到角色记忆
    expect(sent[0]).toContain("你正在接手另一个 Provider");
    expect(sent[0]).not.toContain("REVOKED_SKILL_CONTEXT");
    const state = await service.state("task");
    expect(JSON.stringify(state)).not.toContain("SECRET_ROLE_MEMORY");  // 人看到的会话里仍然没有记忆正文
    expect(JSON.stringify(state)).not.toContain("REVOKED_SKILL_CONTEXT");
  });

  test("Runner read falls back to durable local state when the socket is unavailable", async () => {
    const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root); commands.accept({ commandId: "local", kind: "start-run", runId: "local-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text: "x" }) }); new RunRepository(root).append({ schemaVersion: 1, eventId: "local-accepted", type: "command-accepted", at: "2026-08-16T00:00:00.000Z", commandId: "local", runId: "local-run", taskId: "task", sessionId: "task", providerId: "claude" }); events.append({ eventId: "local-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "local", runId: "local-run", sessionId: "task", providerId: "claude" }); events.append({ eventId: "local-message", type: "message-completed", at: "2026-08-16T00:00:02.000Z", commandId: "local", runId: "local-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ text: "durable" }) });
    const bridge = new SessionRunnerBridgeStore(root); bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: JSON.stringify({ text: "x" }), identity: { commandId: "local", runId: "local-run" } });
    const state = await new KernelSessionService(root, {}).state("task"); expect(state).toMatchObject({ stale: true, errorCode: "RUNNER_UNAVAILABLE", messages: [{ role: "assistant", text: "durable" }, { role: "user", text: "x" }], turn: "running" });
  });

  test("cwd grants and full access are Kernel policy, not provider input", async () => {
    const root = fresh(), { cwd } = seed(root); const outside = fresh(); let clients = 0;
    expect(validateDirectoryGrant(cwd, [cwd])).toBe(realpathSync(cwd));
    expect(() => validateDirectoryGrant(outside, [cwd])).toThrow(KernelSessionPolicyError);
    // 这条断言的前提是「没开 allowFullAccess」，必须自己钉死，不能吃运行环境里的 config.json：
    // 主检出的生产 config 开着 allowFullAccess=true，策略门放行后往下真去连 Runner，
    // 拿到的是 RUNNER_UNAVAILABLE 而不是 SESSION_ACCESS_NOT_GRANTED（2026-08-22 实测假失败）。
    const previousFullAccess = cfg.architecture.allowFullAccess;
    cfg.architecture.allowFullAccess = false;
    try {
      const service = new KernelSessionService(root, { roots: [cwd] });
      await expect(service.setAccess("task", "bypass")).rejects.toMatchObject({ code: "SESSION_ACCESS_NOT_GRANTED" });
    } finally { cfg.architecture.allowFullAccess = previousFullAccess; }
    const noRoots = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => { clients++; throw new Error("must not connect"); }));
    await expect(noRoots.addDirectory("task", cwd)).rejects.toMatchObject({ code: "SESSION_CWD_NOT_GRANTED" });
    expect(clients).toBe(0);
  });
  test("successful add-dir/set-access persist grants while definite failure leaves them unchanged",async()=>{const root=fresh(),cwd=join(root,"repo"),extra=join(root,"extra");mkdirSync(cwd);mkdirSync(extra);const repo=new SessionRepository(root);repo.reserve({taskId:"grants",providerId:"claude",cwd,access:"workspace"});const success:any={require(){},submit:async(_task:any,_session:any,_kind:any,_input:any,identity:any)=>identity,waitTerminal:async()=>[]};const previous=cfg.architecture.allowFullAccess;cfg.architecture.allowFullAccess=true;try{const service=new KernelSessionService(root,{roots:[root]},success);await service.addDirectory("grants",extra);await service.setAccess("grants","full-access");expect(new SessionRepository(root).getByTaskId("grants")).toMatchObject({access:"full-access",extraDirs:[realpathSync(extra)]});const failed:any={...success,waitTerminal:async()=>{throw Object.assign(new Error("definite"),{code:"RUNNER_CONTROL_FAILED",outcomeUnknown:false});}};await expect(new KernelSessionService(root,{roots:[root]},failed).setAccess("grants","workspace")).rejects.toThrow("definite");expect(new SessionRepository(root).getByTaskId("grants")?.access).toBe("full-access");}finally{cfg.architecture.allowFullAccess=previous;}});

  test("Codex approval fails capability gate before any Runner connection", async () => {
    const root = fresh(); seed(root, "codex"); let clients = 0;
    const runner = new RunnerSessionConsumer(root, () => { clients++; throw new Error("unexpected"); });
    const service = new KernelSessionService(root, {}, runner);
    await expect(service.respondApproval("task", "request", { allow: true })).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNSUPPORTED" });
    expect(clients).toBe(0);
  });

  test("CodeBuddy 声明 approval：能力表不得与 Runner 侧 Provider 声明分叉", async () => {
    // 回归 2026-09-16：CLI 无 --permission-prompt-tool 曾被误当成「没有审批桥」而抽掉 approval。
    // 旗标只是真 CC 的启动开关，桥是 stream-json 的 control_request/can_use_tool ↔ control_response，克隆 CLI 照发；
    // 漏声明的后果是审批卡弹得出、答不了，turn 挂到 runner 重启才收敛成 unknown-outcome。
    expect(PROVIDER_CAPABILITIES.codebuddy.has("approval")).toBe(true);
    // 唯一差别是 fork：codebuddy 的 --fork-session 未实测，Kernel 不放行
    expect([...PROVIDER_CAPABILITIES.codebuddy].sort()).toEqual([...PROVIDER_CAPABILITIES.claude].filter((capability) => capability !== "fork").sort());
    // 两处能力表同源约束：kernel 白名单必须是 Runner 侧 Provider 声明的子集，否则又会一处放行一处拒
    for (const capability of PROVIDER_CAPABILITIES.codebuddy) expect(CLAUDE_PROVIDER_CAPABILITIES.has(capability as never)).toBe(true);
    const root = fresh(); seed(root, "codebuddy");
    const runner = new RunnerSessionConsumer(root, () => { throw new Error("unexpected"); });
    const service = new KernelSessionService(root, {}, runner);
    const error = await service.respondApproval("task", "request", { allow: true }).then(() => null, (e) => e);
    expect(error?.code).not.toBe("PROVIDER_CAPABILITY_UNSUPPORTED");
  });

  test("pi 能力表与 Runner 声明同源：含 set-options，拦 approval/add-dir/set-access", async () => {
    expect([...PROVIDER_CAPABILITIES.pi].sort()).toEqual([...PI_PROVIDER_CAPABILITIES].sort());
    expect(PROVIDER_CAPABILITIES.pi.has("set-options")).toBe(true);
    expect(PROVIDER_CAPABILITIES.pi.has("approval")).toBe(false);
    const root = fresh(), { cwd } = seed(root, "pi");
    let clients = 0;
    const runner = new RunnerSessionConsumer(root, () => { clients++; throw new Error("unexpected"); });
    const service = new KernelSessionService(root, { roots: [root] }, runner);
    await expect(service.respondApproval("task", "request", { allow: true })).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNSUPPORTED" });
    await expect(service.addDirectory("task", cwd)).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNSUPPORTED" });
    await expect(service.setAccess("task", "full-access")).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNSUPPORTED" });
    expect(clients).toBe(0);
    // reconfigure (set-options) 放行到 Runner 阶段，不被能力门误拦
    const recErr = await service.reconfigure("task", { model: "demo/model-alpha" }).then(() => null, (e) => e);
    expect(recErr?.code).not.toBe("PROVIDER_CAPABILITY_UNSUPPORTED");
  });

  test("control uncertainty preserves receipt, does not drift grants, and approval forwards remember", async () => {
    const root = fresh(), { cwd, session } = seed(root); const extra = join(root, "extra"); mkdirSync(extra); const bodies: any[] = [];
    const unavailable: any = { request: async () => { throw Object.assign(new Error("lost"), { code: "RUNNER_REQUEST_OUTCOME_UNKNOWN" }); }, close() {} };
    const service = new KernelSessionService(root, { roots: [root] }, new RunnerSessionConsumer(root, () => unavailable, (() => { let n = 0; return () => `id-${++n}`; })()));
    const uncertain = service.addDirectory("task", extra); await expect(uncertain).rejects.toMatchObject({ outcomeUnknown: true }); try { await uncertain; } catch (error: any) { expect(error.commandId).toBeString(); expect(new SessionRunnerBridgeStore(root).list("task").some((c) => c.commandId === error.commandId && c.kind === "add-dir" && !c.terminal)).toBe(true); }
    expect(new SessionRepository(root).getByTaskId("task")?.extraDirs ?? []).not.toContain(realpathSync(extra));
    const fake: any = { request: async (_kind: string, body: any) => { bodies.push(body); return { kind: "accepted" }; }, close() {} };
    await new RunnerSessionConsumer(root, () => fake, () => "approval-command").approval(session, "active-run", "request", { allow: true, remember: "global" });
    expect(JSON.parse(bodies[0].input).remember).toBe("global");
    const rejected: any = { request: async () => { throw Object.assign(new Error("conflict"), { code: "RUNNER_COMMAND_CONFLICT" }); }, close() {} };
    await expect(new RunnerSessionConsumer(root, () => rejected, () => "known-command").submit("task", session, "add-dir", { dir: cwd })).rejects.toMatchObject({ code: "RUNNER_COMMAND_CONFLICT", outcomeUnknown: false });
  });

  test("pre-accept /new rejection closes the bridge and preserves native history and the queue", async () => {
    const root = fresh(), { cwd } = seed(root), repo = new SessionRepository(root);
    repo.bind({ taskId: "task", providerId: "claude", nativeRef: "old-ref", cwd });
    const queue = new SessionInputQueueStore(root), item = parseQueued("keep draft"); queue.push("task", item);
    const fake: any = { request: async () => { throw Object.assign(new Error("paused"), { code: "RUNNER_BREAKER_PAUSED" }); }, close() {} };
    const service = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => fake));
    await expect(service.newSession("task")).rejects.toMatchObject({ code: "RUNNER_BREAKER_PAUSED", outcomeUnknown: false });
    expect(repo.getByTaskId("task")).toMatchObject({ nativeRef: "old-ref" });
    expect(repo.getByTaskId("task")?.pendingHistoryReset).toBeUndefined();
    expect(queue.list("task")).toEqual([item]);
    expect(new SessionRunnerBridgeStore(root).list("task")).toMatchObject([{ kind: "new-session", terminal: true, disposition: "rejected", errorCode: "RUNNER_BREAKER_PAUSED" }]);
    expect(new RunnerCommandJournal(root).readStrict()).toHaveLength(0);
  });

  test("lost IPC acknowledgement recovers an exact durable receipt and retry does not resubmit", async () => {
    const root = fresh(); seed(root); let writes = 0;
    const client: any = {
      async request(_kind: string, body: any) {
        writes++;
        persistTestDispatch(root, body);
        throw Object.assign(new Error("ack lost"), { code: "RUNNER_REQUEST_OUTCOME_UNKNOWN" });
      }, close() {},
    };
    const service = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => client));
    const input = { text: "run once", clientMutationId: "lost-ack" };
    const accepted = await service.send("task", input);
    expect(accepted).toMatchObject({ queued: false, commandId: expect.any(String), runId: expect.any(String) });
    expect(await service.send("task", input)).toEqual(accepted);
    expect(writes).toBe(1);
    expect(readRunJournalStrict(root)).toMatchObject([{ type: "command-accepted", commandId: accepted.commandId }]);
  });

  test("a possibly accepted multi-input batch persists across polls and does not replay", async () => {
    const root = fresh(); seed(root); const queue = new SessionInputQueueStore(root), bridge = new SessionRunnerBridgeStore(root);
    const first = parseQueued("first"), second = parseQueued("second"), later = parseQueued("/later");
    for (const item of [first, second, later]) queue.push("task", item);
    let writes = 0;
    const client: any = { async request() { writes++; throw Object.assign(new Error("ack lost"), { code: "RUNNER_REQUEST_OUTCOME_UNKNOWN" }); }, async queryCommand() { return { body: { events: [] } }; }, close() {} };
    const consumer = new RunnerSessionConsumer(root, () => client);
    const firstService = new KernelSessionService(root, {}, consumer);
    await firstService.resumePending();
    for (let i = 0; i < 50 && writes === 0; i++) await Bun.sleep(5);
    const command = bridge.list("task")[0];
    expect(queue.pendingBatch("task")).toMatchObject({ commandId: command.commandId, items: [first, second] });
    expect(queue.list("task")).toEqual([later]);
    const restarted = new KernelSessionService(root, {}, consumer);
    expect(await restarted.removeQueued("task", first.id)).toMatchObject({ removed: false });
    expect(await restarted.removeQueued("task", later.id)).toMatchObject({ removed: true });
    await restarted.resumePending();
    await restarted.state("task");
    expect(writes).toBe(1);
    expect(readRunJournalStrict(root)).toHaveLength(0);
  });

  test("targeted interrupt refuses a stale command or Run ID with a new active turn", async () => {
    const root = fresh(); seed(root); const runs = new RunRepository(root);
    const now = new Date().toISOString();
    for (const [type, id] of [["command-accepted", "a"], ["run-started", "s"]] as const) runs.append({ schemaVersion: 1, eventId: id, type, at: now, taskId: "task", sessionId: "task", providerId: "claude", runId: "next-run", commandId: "next-command" });
    let target: string | undefined;
    const runner: any = { async interrupt(_session: unknown, runId: string, receipt: unknown) { target = runId; return receipt; }, async waitTerminal() {} };
    const service = new KernelSessionService(root, {}, runner);
    for (const stale of ["previous-run", "previous-command"]) await expect(service.interrupt("task", stale)).rejects.toMatchObject({ code: "SESSION_RUN_CHANGED" });
    expect(target).toBeUndefined();
    await service.interrupt("task", "next-command");
    expect(target).toBe("next-run");
  });

  test("4f9b34c phantom launch and paused queue can be drained and retracted independently", async () => {
    const root = fresh(); seed(root);
    const server = new RunnerServer(root, () => { throw new Error("should not run"); });
    const breaker = createBreaker(join(root, "heartbeat"));
    breaker.noteFailure("runner", "401 unauthorized");
    const bridge = new SessionRunnerBridgeStore(root), queue = new SessionInputQueueStore(root);
    const command = bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: "first", clientMutationId: "assistant:first" }).command;
    const item = parseQueued("never auto-send me", [], "assistant:next", true); queue.push("task", item);
    new RunRepository(root).append({ schemaVersion: 1, eventId: `runner:accepted:${command.commandId}`, type: "command-accepted", at: command.createdAt, commandId: command.commandId, runId: command.runId, taskId: "task", sessionId: "task", providerId: "claude" });
    const file = join(root, "session-runner-bridge.json"), raw = JSON.parse(readFileSync(file, "utf8"));
    raw.commands[0].createdAt = "2026-01-01T00:00:00.000Z"; writeFileSync(file, JSON.stringify(raw));
    server.start();
    try {
      const service = new KernelSessionService(root, {});
      await expect(service.interrupt("task", command.runId)).rejects.toMatchObject({ code: "SESSION_RUN_CHANGED" });
      expect((await service.state("task")).queued).toMatchObject([{ id: item.id }]);
      expect(await service.removeQueued("task", item.id)).toMatchObject({ removed: true });
      await expect(service.drainUnknown({ sessionId: "task", commandId: command.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).resolves.toMatchObject({ outcome: "unknown-outcome" });
      expect(bridge.list("task")).toMatchObject([{ terminal: true, disposition: "unknown-outcome" }]);
      expect(new RunnerCommandJournal(root).readStrict()).toHaveLength(0);
      expect(new RunnerEventJournal(root).readStrict()).toHaveLength(0);
      expect(readFileSync(join(root, "session-drain-audit.jsonl"), "utf8")).toContain("kernel-reservation-only");
    } finally { server.stop(); }
  });

  test("explicit aged drain records unknown outcome without deleting evidence", async () => {
    const root = fresh(); seed(root); const bridge = new SessionRunnerBridgeStore(root), reserved = bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: "prompt", identity: { commandId: "stuck-command", runId: "stuck-run" } }).command, file = join(root, "session-runner-bridge.json"); const raw = JSON.parse(readFileSync(file, "utf8")); raw.commands[0].createdAt = "2026-01-01T00:00:00.000Z"; writeFileSync(file, JSON.stringify(raw)); const service = new KernelSessionService(root, {});
    await expect(service.drainUnknown({ sessionId: "task", commandId: reserved.commandId, confirm: "wrong" })).rejects.toMatchObject({ code: "SESSION_DRAIN_CONFIRM_REQUIRED" });
    expect(await service.drainUnknown({ sessionId: "task", commandId: reserved.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).toMatchObject({ commandId: "stuck-command", runId: "stuck-run", outcome: "unknown-outcome" });
    expect(bridge.list("task")[0].terminal).toBe(true); expect(readFileSync(join(root, "session-drain-audit.jsonl"), "utf8")).toContain("stuck-command"); expect(existsSync(file)).toBe(true);
  });

  test("drain reconciles a real terminal event and audits its actual outcome", async () => {
    const root = fresh(); seed(root); const bridge = new SessionRunnerBridgeStore(root), command = bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "new-session", serializedInput: "{}", identity: { commandId: "finished-command", runId: "finished-run" } }).command, commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: command.commandId, kind: "new-session", runId: command.runId, sessionId: "task", providerId: "claude", input: "{}" }); events.append({ eventId: "finished-start", type: "started", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: "task", providerId: "claude" }); events.append({ eventId: "finished-done", type: "completed", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: "task", providerId: "claude" });
    expect(await new KernelSessionService(root, {}).drainUnknown({ sessionId: "task", commandId: command.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).toMatchObject({ outcome: "completed" });
    expect(JSON.parse(readFileSync(join(root, "session-drain-audit.jsonl"), "utf8").trim()).outcome).toBe("completed");
  });

  test("explicit drain refuses a command still owned by a live Runner", async () => {
    const root = fresh(); seed(root); let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    const provider: RunnerProvider = { async *execute(command) { yield { eventId: `${command.commandId}:start`, type: "started", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; await held; yield { eventId: `${command.commandId}:done`, type: "completed", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }; } };
    const server = new RunnerServer(root, () => provider); server.start();
    try {
      const service = new KernelSessionService(root, {}), receipt = await service.send("task", { text: "hold" });
      for (let i = 0; i < 50 && !new RunnerEventJournal(root).readStrict().some((e) => e.commandId === receipt.commandId && e.type === "started"); i++) await Bun.sleep(10);
      const file = join(root, "session-runner-bridge.json"), raw = JSON.parse(readFileSync(file, "utf8")); raw.commands[0].createdAt = "2026-01-01T00:00:00.000Z"; writeFileSync(file, JSON.stringify(raw));
      await expect(service.drainUnknown({ sessionId: "task", commandId: receipt.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).rejects.toMatchObject({ code: "SESSION_DRAIN_ACTIVE" });
      expect(new SessionRunnerBridgeStore(root).list("task")[0].terminal).toBe(false);
    } finally { release(); await Bun.sleep(20); server.stop(); }
  });

  test("drain verifies age and does not treat a missing socket with a live lock as unowned", async () => {
    const root = fresh(); seed(root); const bridge = new SessionRunnerBridgeStore(root);
    const command = bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: "prompt" }).command;
    const service = new KernelSessionService(root, {});
    const input = { sessionId: "task", commandId: command.commandId, confirm: "MARK_UNKNOWN_OUTCOME" };
    await expect(service.drainUnknown(input)).rejects.toMatchObject({ code: "SESSION_DRAIN_TOO_RECENT" });
    const file = join(root, "session-runner-bridge.json"), raw = JSON.parse(readFileSync(file, "utf8"));
    raw.commands[0].createdAt = "2026-01-01T00:00:00.000Z"; writeFileSync(file, JSON.stringify(raw));
    mkdirSync(join(root, "runner", ".instance-lock"), { recursive: true });
    await expect(service.drainUnknown(input)).rejects.toMatchObject({ code: "SESSION_DRAIN_RUNNER_UNVERIFIED" });
    expect(bridge.list("task")[0].terminal).toBe(false);
  });

  test("Runner control lease is durable while active Run prevents ownership races", async () => {
    const root = fresh(); seed(root); const service = new KernelSessionService(root, {});
    expect(await service.acquireControl("task", "observing")).toMatchObject({ sessionId: "task", control: "observing" }); expect(new SessionRepository(root).getByTaskId("task")?.control).toBe("observing");
    const runs = new RunRepository(root); runs.append({ schemaVersion: 1, eventId: "lease-a", type: "command-accepted", at: "2026-08-16T00:00:00.000Z", commandId: "lease-command", runId: "lease-run", taskId: "task", sessionId: "task", providerId: "claude" }); runs.append({ schemaVersion: 1, eventId: "lease-d", type: "run-dispatching", at: "2026-08-16T00:00:01.000Z", commandId: "lease-command", runId: "lease-run", taskId: "task", sessionId: "task", providerId: "claude" }); runs.append({ schemaVersion: 1, eventId: "lease-s", type: "run-started", at: "2026-08-16T00:00:02.000Z", commandId: "lease-command", runId: "lease-run", taskId: "task", sessionId: "task", providerId: "claude" });
    expect(await service.acquireControl("task", "observing")).toMatchObject({ control: "observing" });
    await expect(service.acquireControl("task", "ownward")).rejects.toMatchObject({ code: "SESSION_CONTROL_BUSY" });
  });

  test("释放/接管输入权在常驻投影器上立刻可见（增量投影不许吐旧租约）", async () => {
    const root = fresh(); seed(root); const service = new KernelSessionService(root, {});
    expect((await service.state("task")).control).toBe("ownward");   // 先投影一次：投影器从此常驻复用
    await service.acquireControl("task", "observing");
    // 记录已经是 observing，投影再吐 ownward 的话：网页上「接管输入」按钮不回来，而写路径按记录判租约直接拒
    expect((await service.state("task")).control).toBe("observing");
    expect(service.projectForIndex("task")?.state.control).toBe("observing");
    await service.acquireControl("task", "ownward");
    expect((await service.state("task")).control).toBe("ownward");
    expect((await service.states(["task"])).get("task")?.control).toBe("ownward");
  });

  test("follow-up durable accept reopens an exited Task before any later sync",async()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);writeFileSync(join(root,"tasks.json"),JSON.stringify([{id:"task",project:"p",projectDir:cwd,cwd,task:"x",mode:"claude-bg",engine:true,startedAt:"2026-08-17T00:00:00.000Z",endedAt:"2026-08-17T00:01:00.000Z",status:"exited",exitCode:0,commandId:"old",runId:"old-run"}]));new SessionRepository(root).bind({taskId:"task",providerId:"claude",nativeRef:"native",cwd});const fake:any={require(){},submit:async(_task:any,_session:any,_kind:any,_input:any,identity:any)=>identity};const receipt=await new KernelSessionService(root,{},fake).send("task",{text:"follow up"});const task=JSON.parse(readFileSync(join(root,"tasks.json"),"utf8"))[0];expect(task).toMatchObject({status:"running",launchState:"accepted",commandId:receipt.commandId,runId:receipt.runId,uncertain:false});expect(task.endedAt).toBeUndefined();expect(task.exitCode).toBeUndefined();});
  test("Task projection lock/corruption cannot turn durable accepted send into client failure",async()=>{for(const mode of["busy","corrupt"] as const){const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);new SessionRepository(root).bind({taskId:"task",providerId:"claude",nativeRef:"native",cwd});if(mode==="corrupt")writeFileSync(join(root,"tasks.json"),"{");else{writeFileSync(join(root,"tasks.json"),JSON.stringify([{id:"task",project:"p",projectDir:cwd,cwd,task:"x",mode:"claude-bg",engine:true,startedAt:"now",status:"exited"}]));const lock=join(root,".tasks.write.lock");mkdirSync(lock);writeFileSync(join(lock,"owner.json"),JSON.stringify({pid:process.pid,createdAt:Date.now(),token:"held"}));}let syncs=0,submits=0;const fake:any={require(){},submit:async(_task:any,_session:any,_kind:any,_input:any,identity:any)=>{submits++;return identity;},syncCommand:async()=>{syncs++;return[{sequence:1,type:"completed"}]}};const receipt=await new KernelSessionService(root,{},fake).send("task",{text:"accepted"});expect(receipt).toMatchObject({commandId:expect.any(String),runId:expect.any(String)});await Bun.sleep(10);expect(submits).toBe(1);expect(syncs).toBeGreaterThan(0);expect(new SessionRunnerBridgeStore(root).list("task")).toHaveLength(1);}});
  test("turn idempotency only reuses an explicit client mutation id", () => {
    const root = fresh(), bridge = new SessionRunnerBridgeStore(root), base = { taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run" as const, serializedInput: "same" };
    const a = bridge.reserve(base), b = bridge.reserve(base); expect(b.reused).toBe(false); expect(b.command.commandId).not.toBe(a.command.commandId);
    const c = bridge.reserve({ ...base, clientMutationId: "retry-key" }), d = bridge.reserve({ ...base, clientMutationId: "retry-key" }); expect(d.reused).toBe(true); expect(d.command.commandId).toBe(c.command.commandId);
  });

  // 接力后的 Session id 是 `task:handoff:uuid`、不在自己的 taskIds 里。审批投影按 Session id 自动放行时，
  // taskId() 退回 session.id，finishControl 投影完成事件就抛 SESSION_PROVIDER_DRIFT：答复其实已送达 CLI，
  // 却被当失败、又开 Action 弹审批——「总是批准」在接力会话里从没生效过（2026-09-15 本机实测）
  test("handoff Session approval addressed by Session id resolves to its owning task", async () => {
    const root = fresh(), cwd = join(root, "repo"), repo = new SessionRepository(root); mkdirSync(cwd);
    const first = repo.reserve({ taskId: "task", providerId: "codex", cwd });
    const current = repo.handoff({ taskId: "task", expectedSessionId: first.id, providerId: "claude", reason: "switch" }).current;
    expect(current.taskIds).not.toContain(current.id);
    const at = new Date().toISOString(), commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root), runs = new RunRepository(root);
    const base = { schemaVersion: 1 as const, at, commandId: "turn", runId: "run", taskId: "task", sessionId: current.id, providerId: "claude" };
    commands.accept({ commandId: "turn", kind: "send-input", runId: "run", sessionId: current.id, providerId: "claude", input: JSON.stringify({ text: "go" }) });
    runs.append({ ...base, eventId: "accepted", type: "command-accepted" }); runs.append({ ...base, eventId: "started", type: "run-started" });
    events.append({ eventId: "turn-started", type: "started", at, commandId: "turn", runId: "run", sessionId: current.id, providerId: "claude" });
    events.append({ eventId: "asked", type: "approval-requested", at, commandId: "turn", runId: "run", sessionId: current.id, providerId: "claude", approvalRequestId: "request", payload: JSON.stringify({ toolName: "Bash", input: { command: "ls" } }) });
    const client: any = {
      request: async (kind: string, body: any) => { if (kind === "approval-response") { commands.accept({ commandId: body.commandId, kind: "approval-response", runId: body.runId, sessionId: body.sessionId, providerId: body.providerId, approvalRequestId: body.approvalRequestId, input: body.input }); events.append({ eventId: "answer-started", type: "started", at, commandId: body.commandId, runId: body.runId, sessionId: body.sessionId, providerId: "claude" }); events.append({ eventId: "answered", type: "completed", at, commandId: body.commandId, runId: body.runId, sessionId: body.sessionId, providerId: "claude" }); } return { kind: "accepted" }; },
      queryCommand: async (commandId: string) => ({ body: { events: events.readStrict().filter((e) => e.commandId === commandId), truncated: false } }),
      close() {},
    };
    const service = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => client));
    await expect(service.respondApproval(current.id, "request", { allow: true })).resolves.toMatchObject({ queued: false });
    expect(new SessionRunnerBridgeStore(root).list(current.id).find((c) => c.kind === "approval-response")?.taskId).toBe("task");
  });

  // 审批投影以前只挂 60s 定时器：「总是批准」规则命中也要等最多一分钟，人往往先看到审批卡片自己点了
  test("sync notifies the approval listener as soon as an approval-requested event is pulled", async () => {
    const root = fresh(); seed(root); const seen: string[] = []; let pulls = 0;
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: "prompt", identity: { commandId: "turn", runId: "run" } });
    const runner: any = { syncCommand: async () => ++pulls === 1 ? [{ sequence: 1, type: "approval-requested" }] : [{ sequence: 2, type: "completed" }] };
    onRunnerApprovalRequested((dataRoot) => seen.push(dataRoot));
    try { await new KernelSessionService(root, {}, runner).resumePending(); } finally { onRunnerApprovalRequested(null); }
    expect(seen).toEqual([root]);
  });

  // 2026-10-17：没选 bypass 派出去的 claude 会话，人对着审批卡想放开——会话里没有任何办法（「总是」只记一类命令，下一条照问）。
  // 轮次里切到全部放行：本轮挂着的工具审批当场放行并记审计，提问照旧等人答；授权落盘，再叫醒审批投影收之后冒出来的
  test("set-access mid-turn approve-all answers pending tool approvals, leaves questions to the user and wakes the approval sweep", async () => {
    const root = fresh(), { session: s } = seed(root), at = new Date().toISOString(), commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root), runs = new RunRepository(root);
    const turn = { at, commandId: "turn", runId: "run", sessionId: s.id, providerId: "claude" };
    commands.accept({ commandId: "turn", kind: "send-input", runId: "run", sessionId: s.id, providerId: "claude", input: JSON.stringify({ text: "go" }) });
    runs.append({ schemaVersion: 1, ...turn, taskId: "task", eventId: "accepted", type: "command-accepted" }); runs.append({ schemaVersion: 1, ...turn, taskId: "task", eventId: "run-started", type: "run-started" });
    events.append({ ...turn, eventId: "turn-started", type: "started" });
    events.append({ ...turn, eventId: "ask-tool", type: "approval-requested", approvalRequestId: "tool-req", payload: JSON.stringify({ kind: "tool", toolName: "Bash", input: { command: "grep -n fail /tmp/verify.log" } }) });
    events.append({ ...turn, eventId: "ask-question", type: "approval-requested", approvalRequestId: "question-req", payload: JSON.stringify({ kind: "question", question: "走哪边？", options: ["左", "右"] }) });
    const answered: string[] = [], done = (body: any) => { for (const type of ["started", "completed"] as const) events.append({ eventId: `${body.commandId}-${type}`, type, at, commandId: body.commandId, runId: body.runId, sessionId: body.sessionId, providerId: "claude" }); };
    const client: any = {
      request: async (kind: string, body: any) => {
        if (kind === "submit") { commands.accept({ commandId: body.commandId, kind: body.kind, runId: body.runId, sessionId: body.sessionId, providerId: body.providerId, input: body.input }); done(body); }
        if (kind === "approval-response") { answered.push(body.approvalRequestId); commands.accept({ commandId: body.commandId, kind: "approval-response", runId: body.runId, sessionId: body.sessionId, providerId: body.providerId, approvalRequestId: body.approvalRequestId, input: body.input }); done(body); }
        return { kind: "accepted" };
      },
      queryCommand: async (commandId: string) => ({ body: { events: events.readStrict().filter((e) => e.commandId === commandId), truncated: false } }),
      close() {},
    };
    const previous = cfg.architecture.allowFullAccess, seen: string[] = []; cfg.architecture.allowFullAccess = true; onRunnerApprovalRequested((dataRoot) => seen.push(dataRoot));
    try {
      const result = await new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => client)).setAccess("task", "full-access");
      expect(result).toMatchObject({ providerId: "claude", running: true, approved: 1 });
      expect(answered).toEqual(["tool-req"]);
      expect(JSON.parse(commands.readInput(commands.readStrict().find((c) => c.kind === "set-access")!)!)).toEqual({ access: "bypass" });
      expect(new SessionRepository(root).getByTaskId("task")?.access).toBe("full-access");
      expect(seen).toEqual([root]);
      const audit = readFileSync(join(root, "approval-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(audit).toEqual([expect.objectContaining({ taskId: "task", requestId: "tool-req", decision: "auto-allow", by: "system", kind: "bash", pattern: "grep" })]);
    } finally { onRunnerApprovalRequested(null); cfg.architecture.allowFullAccess = previous; }
  });
});

describe("normalized Runner event projection", () => {
  const event = (type: RunnerEventRecord["type"], sequence: number): RunnerEventRecord => ({ schemaVersion: 1, eventId: `event-${sequence}`, sequence, type, at: `2026-08-16T00:00:0${sequence}.000Z`, commandId: "command", runId: "run", sessionId: "task", providerId: "claude" });
  test("started/terminal dual-write one Run and duplicate event is idempotent", () => {
    const root = fresh(); seed(root); new RunRepository(root).append({ schemaVersion: 1, eventId: "accepted", type: "command-accepted", at: "2026-08-16T00:00:00.000Z", commandId: "command", runId: "run", taskId: "task", sessionId: "task", providerId: "claude" });
    projectRunnerEvent(root, "task", event("dispatching", 1)); projectRunnerEvent(root, "task", event("started", 2)); projectRunnerEvent(root, "task", event("completed", 3)); projectRunnerEvent(root, "task", event("completed", 3));
    expect(readRunJournalStrict(root).map((e) => e.type)).toEqual(["command-accepted", "run-dispatching", "run-started", "run-completed"]);
  });
  test("provider/ref drift fails closed", () => { const root = fresh(); seed(root, "codex"); expect(() => projectRunnerEvent(root, "task", event("started", 1))).toThrow(KernelSessionPolicyError); });
  test("turn event without Kernel accepted fails closed while control event remains non-Run", () => {
    const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "missing", kind: "start-run", runId: "missing-run", sessionId: "task", providerId: "claude", input: "{}" }); const started = events.append({ eventId: "missing-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "missing", runId: "missing-run", sessionId: "task", providerId: "claude" }).record; expect(() => projectRunnerEvent(root, "task", started)).toThrow("Kernel accepted");
    commands.accept({ commandId: "control", kind: "add-dir", runId: "control-run", sessionId: "task", providerId: "claude", input: "{}" }); const control = events.append({ eventId: "control-start", type: "started", at: "2026-08-16T00:00:02.000Z", commandId: "control", runId: "control-run", sessionId: "task", providerId: "claude" }).record; expect(() => projectRunnerEvent(root, "task", control)).not.toThrow();
  });
  test("completed control event durably projects grants for crash recovery", () => {
    const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "set-access", serializedInput: JSON.stringify({ access: "bypass" }), authorizedAccess: "bypass", identity: { commandId: "grant", runId: "control-run" } });
    commands.accept({ commandId: "grant", kind: "set-access", runId: "control-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ access: "bypass" }) });
    events.append({ eventId: "grant-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "grant", runId: "control-run", sessionId: "task", providerId: "claude" });
    const completed = events.append({ eventId: "grant-done", type: "completed", at: "2026-08-16T00:00:02.000Z", commandId: "grant", runId: "control-run", sessionId: "task", providerId: "claude" }).record;
    projectRunnerEvent(root, "task", completed); expect(new SessionRepository(root).getByTaskId("task")?.access).toBe("bypass"); expect(readRunJournalStrict(root)).toHaveLength(0);
  });
  test("control completion without Kernel acceptance cannot mutate grants", () => { const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root); commands.accept({ commandId: "unaccepted-grant", kind: "set-access", runId: "control-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ access: "bypass" }) }); events.append({ eventId: "unaccepted-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "unaccepted-grant", runId: "control-run", sessionId: "task", providerId: "claude" }); const done = events.append({ eventId: "unaccepted-done", type: "completed", at: "2026-08-16T00:00:02.000Z", commandId: "unaccepted-grant", runId: "control-run", sessionId: "task", providerId: "claude" }).record; expect(() => projectRunnerEvent(root, "task", done)).toThrow("Kernel acceptance"); expect(new SessionRepository(root).getByTaskId("task")?.access).toBeUndefined(); });
  test("completed add-dir revalidates the exact roots captured by Kernel acceptance", () => {
    const root = fresh(), { cwd } = seed(root), outside = fresh(), commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "add-dir", serializedInput: JSON.stringify({ dir: outside }), authorizedRoots: [cwd], identity: { commandId: "bad-dir", runId: "control-run" } });
    commands.accept({ commandId: "bad-dir", kind: "add-dir", runId: "control-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ dir: outside }) });
    events.append({ eventId: "bad-dir-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "bad-dir", runId: "control-run", sessionId: "task", providerId: "claude" });
    const completed = events.append({ eventId: "bad-dir-done", type: "completed", at: "2026-08-16T00:00:02.000Z", commandId: "bad-dir", runId: "control-run", sessionId: "task", providerId: "claude" }).record;
    expect(() => projectRunnerEvent(root, "task", completed)).toThrow(KernelSessionPolicyError);
    expect(new SessionRepository(root).getByTaskId("task")?.extraDirs ?? []).not.toContain(realpathSync(outside));
  });
  test("session-updated payload copy-forwards Provider nativeRef into SessionRepository", () => {
    const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "native-command", kind: "start-run", runId: "native-run", sessionId: "task", providerId: "claude", input: "{}" });
    new RunRepository(root).append({ schemaVersion: 1, eventId: "native-accepted", type: "command-accepted", at: "2026-08-16T00:00:00.000Z", commandId: "native-command", runId: "native-run", taskId: "task", sessionId: "task", providerId: "claude" });
    events.append({ eventId: "native-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "native-command", runId: "native-run", sessionId: "task", providerId: "claude" });
    const updated = events.append({ eventId: "native-update", type: "session-updated", at: "2026-08-16T00:00:02.000Z", commandId: "native-command", runId: "native-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ nativeRef: "claude-native" }) }).record;
    projectRunnerEvent(root, "task", updated); expect(new SessionRepository(root).getByTaskId("task")).toMatchObject({ nativeRef: "claude-native", recoverable: true });
    const cleared = events.append({ eventId: "native-clear", type: "session-updated", at: "2026-08-16T00:00:03.000Z", commandId: "native-command", runId: "native-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ nativeRef: null }) }).record;
    projectRunnerEvent(root, "task", cleared); expect(new SessionRepository(root).getByTaskId("task")).toMatchObject({ nativeRef: null, previousRefs: ["claude-native"], recoverable: false });
  });
  test("replaying an older new-session null cannot erase a newer Provider ref", () => {
    const root = fresh(); seed(root); const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "clear-command", kind: "new-session", runId: "clear-run", sessionId: "task", providerId: "claude", input: "{}" }); events.append({ eventId: "clear-start", type: "started", at: "2026-08-16T00:00:01.000Z", commandId: "clear-command", runId: "clear-run", sessionId: "task", providerId: "claude" }); const oldClear = events.append({ eventId: "old-clear", type: "session-updated", at: "2026-08-16T00:00:02.000Z", commandId: "clear-command", runId: "clear-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ nativeRef: null }) }).record; projectRunnerEvent(root, "task", oldClear);
    commands.accept({ commandId: "new-command", kind: "start-run", runId: "new-run", sessionId: "task", providerId: "claude", input: "{}" }); new RunRepository(root).append({ schemaVersion: 1, eventId: "new-accepted", type: "command-accepted", at: "2026-08-16T00:00:02.500Z", commandId: "new-command", runId: "new-run", taskId: "task", sessionId: "task", providerId: "claude" }); events.append({ eventId: "new-start", type: "started", at: "2026-08-16T00:00:03.000Z", commandId: "new-command", runId: "new-run", sessionId: "task", providerId: "claude" }); const newRef = events.append({ eventId: "new-ref", type: "session-updated", at: "2026-08-16T00:00:04.000Z", commandId: "new-command", runId: "new-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ nativeRef: "latest" }) }).record; projectRunnerEvent(root, "task", newRef); projectRunnerEvent(root, "task", oldClear); expect(new SessionRepository(root).getByTaskId("task")?.nativeRef).toBe("latest");
  });
  test("AgentState fixture keeps backend+providerId and normalized message lifecycle", () => {
    const root = fresh(), { session } = seed(root); const projector = new RunnerAgentStateProjector(session, (e) => e.type === "delta" ? "hel" : { text: "hello" });
    projector.apply(event("started", 1)); projector.apply({ ...event("delta", 2), payloadRef: "payloads/" + "a".repeat(64) + ".blob", payloadSha256: "a".repeat(64), payloadBytes: 3 }); projector.apply({ ...event("message-completed", 3), payloadRef: "payloads/" + "b".repeat(64) + ".blob", payloadSha256: "b".repeat(64), payloadBytes: 5 }); projector.apply(event("completed", 4));
    expect(projector.state()).toMatchObject({ messages: [{ role: "assistant", text: "hello" }], turn: "idle", alive: false, partial: "", pending: [], backend: "claude", providerId: "claude", control: "ownward" });
  });

  test("first/follow-up/failure/interruption each remain exactly one Run", async () => {
    const root = fresh(), { session } = seed(root), calls: any[] = [], ids = ["c1", "r1", "c2", "r2", "c3", "r3"];
    const fake: any = { request: async (_kind: string, body: any) => { calls.push(body); persistTestDispatch(root, body); return { kind: "accepted", body: { commandId: body.commandId } }; }, close() {} };
    const consumer = new RunnerSessionConsumer(root, () => fake, () => ids.shift()!);
    for (const [kind, terminal] of [["start-run", "completed"], ["send-input", "failed"], ["send-input", "interrupted"]] as const) {
      const receipt = await consumer.submit("task", session, kind, { text: kind });
      projectRunnerEvent(root, "task", { ...event("dispatching", 1), eventId: `${receipt.commandId}-d`, commandId: receipt.commandId, runId: receipt.runId });
      projectRunnerEvent(root, "task", { ...event("started", 2), eventId: `${receipt.commandId}-s`, commandId: receipt.commandId, runId: receipt.runId });
      projectRunnerEvent(root, "task", { ...event(terminal, 3), eventId: `${receipt.commandId}-t`, commandId: receipt.commandId, runId: receipt.runId, ...(terminal === "failed" ? { reason: "provider_exit" as const } : {}) });
    }
    const events = readRunJournalStrict(root); expect(events.filter((e) => e.type === "command-accepted")).toHaveLength(3);
    expect(events.filter((e) => e.type.startsWith("run-") && ["run-completed", "run-failed", "run-interrupted"].includes(e.type))).toHaveLength(3);
  });

  test("Kernel facade import boundary does not reach Provider implementations or workbench", () => {
    const source = ["contracts.ts", "service.ts", "runner-consumer.ts"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    expect(source).not.toMatch(/providers\/(claude-code|codex)|workbench\.ts|dispatch\.ts/);
  });
});

describe("bridge 台账剪枝", () => {
  const DAY = 86_400_000, now = new Date("2026-09-09T00:00:00.000Z");
  const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const cmd = (over: Partial<any> & { commandId: string }) => ({
    runId: `run-${over.commandId}`, taskId: "t1", sessionId: "s1", providerId: "claude", kind: "send-input",
    inputHash: "h".repeat(64), cursor: 0, terminal: true, createdAt: ago(30), ...over,
  });
  const seed = (commands: any[]) => { const root = fresh(); writeFileSync(join(root, "session-runner-bridge.json"), JSON.stringify({ schemaVersion: 1, commands }, null, 2) + "\n"); return root; };
  const idsIn = (root: string) => new SessionRunnerBridgeStore(root).list().map((c) => c.commandId).sort();

  test("只剪窗口外的已终结命令，未终结的一律不动", () => {
    const root = seed([
      cmd({ commandId: "old-done", createdAt: ago(30) }),                    // 旧且已终结 → 该剪
      cmd({ commandId: "old-live", createdAt: ago(30), terminal: false }),   // 旧但还在跑 → 留
      cmd({ commandId: "recent", createdAt: ago(1) }),                       // 窗口内 → 留（也是 s1 最新）
      cmd({ commandId: "other-session", sessionId: "s2", createdAt: ago(40) }), // s2 唯一一条 → 留
    ]);
    expect(pruneBridgeCommands(root, { retentionDays: 7, now })).toMatchObject({ pruned: 1, kept: 3 });
    expect(idsIn(root)).toEqual(["old-live", "other-session", "recent"].sort());
  });

  test("接力与自动压缩命令永不剪：会话历史靠它们把内部消息藏起来或标为系统分隔线", () => {
    const root = seed([
      cmd({ commandId: "handoff-old", createdAt: ago(90), clientMutationId: "handoff:abc" }),
      cmd({ commandId: "compact-old", createdAt: ago(90), clientMutationId: "compact:s1:1" }),
      cmd({ commandId: "plain-old", createdAt: ago(90) }),
      cmd({ commandId: "newest", createdAt: ago(1) }),
    ]);
    pruneBridgeCommands(root, { retentionDays: 7, now });
    expect(idsIn(root)).toEqual(["compact-old", "handoff-old", "newest"]);   // plain-old 走了，接力与自动压缩的留下
  });

  test("每个会话最少留一条：send() 靠 list(sessionId).length 判断会话有没有过命令", () => {
    const root = seed([
      cmd({ commandId: "s1-older", sessionId: "s1", createdAt: ago(90) }),
      cmd({ commandId: "s1-newer", sessionId: "s1", createdAt: ago(60) }),
      cmd({ commandId: "s2-only", sessionId: "s2", createdAt: ago(90) }),
    ]);
    pruneBridgeCommands(root, { retentionDays: 7, now });
    expect(idsIn(root)).toEqual(["s1-newer", "s2-only"]);                    // 两个会话各剩最新的一条
    for (const id of ["s1", "s2"]) expect(new SessionRunnerBridgeStore(root).list(id).length).toBeGreaterThan(0);
  });

  test("没得剪时一个字节都不写（避免每天白白重写整份文件）", () => {
    const root = seed([cmd({ commandId: "recent", createdAt: ago(1) })]);
    const file = join(root, "session-runner-bridge.json"), before = readFileSync(file, "utf8");
    expect(pruneBridgeCommands(root, { retentionDays: 7, now })).toMatchObject({ pruned: 0 });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("剪完的文件仍能通过严格校验，活跃命令的 cursor/terminal 原样保留", () => {
    const root = seed([
      cmd({ commandId: "old-done", createdAt: ago(30) }),
      cmd({ commandId: "live", createdAt: ago(20), terminal: false, cursor: 42 }),   // 更新，故「每会话最新」钉的是它
    ]);
    pruneBridgeCommands(root, { retentionDays: 7, now });
    const left = new SessionRunnerBridgeStore(root).list();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ commandId: "live", cursor: 42, terminal: false });
  });
});

describe("Kernel SessionService fork", () => {
  const origin = (root: string, providerId: "claude" | "codex" | "codebuddy" = "claude") => {
    const cwd = join(root, "repo"); mkdirSync(cwd); const repo = new SessionRepository(root), ref = providerId === "codex" ? "00000000-0000-4000-8000-0000000000aa" : "origin-ref";
    repo.reserve({ taskId: "origin", providerId, cwd, model: providerId === "codex" ? undefined : "opus", effort: "high" }); repo.bind({ taskId: "origin", providerId, nativeRef: ref, cwd });
    writeInitialHistory(root, { sessionId: "origin", providerId, nativeRef: ref, messages: [{ role: "user", text: "goal", ts: "2026-10-01T00:00:00.000Z" }, { role: "assistant", text: "answer", ts: "2026-10-01T00:00:01.000Z" }] });
    return { cwd, repo, ref };
  };
  test("原会话本轮在跑也能分叉：原会话记录/bridge/队列一律不动，新会话带历史与分叉分隔线", async () => {
    const root = fresh(), { cwd, repo } = origin(root), bridge = new SessionRunnerBridgeStore(root);
    // 原会话正在跑一轮（未终态 bridge 命令）
    bridge.reserve({ taskId: "origin", sessionId: "origin", providerId: "claude", kind: "resume-run", serializedInput: JSON.stringify({ text: "busy", images: [] }), identity: { commandId: "origin-cmd", runId: "origin-run" } });
    const recordBefore = repo.getById("origin"), bridgeBefore = JSON.stringify(bridge.list("origin"));
    const runner: any = { require: (providerId: "claude", capability: any) => { if (!PROVIDER_CAPABILITIES[providerId].has(capability)) throw new Error("unsupported"); }, submit: async () => { throw new Error("fork must not submit anything"); }, syncCommand: async () => { throw new Error("fork must not sync the origin"); } };
    const dto = await new KernelSessionService(root, { roots: [root] }, runner).fork("origin", { taskId: "fork" }, { roots: [root], access: "workspace" });
    expect(dto).toMatchObject({ id: "fork", providerId: "claude", nativeRef: null, cwd, model: "opus", effort: "high", taskIds: ["fork"] });
    expect(new SessionRepository(root).getById("origin")).toEqual(recordBefore!); expect(JSON.stringify(bridge.list("origin"))).toBe(bridgeBefore);
    const state = await new KernelSessionService(root, { roots: [root] }, runner).state("fork");
    expect(state.messages.map((m) => [m.role, m.name ?? null, m.text.slice(0, 12)])).toEqual([["user", null, "goal"], ["assistant", null, "answer"], ["system", "fork", "已从原会话分叉：以上是分"]]);
    const forked = new SessionRepository(root).getById("fork")!;
    expect(inputForRunner(root, forked, { text: "next" })).toMatchObject({ forkFrom: "origin-ref" }); expect("nativeRef" in inputForRunner(root, forked, { text: "next" })).toBe(false);
    new SessionRepository(root).bind({ taskId: "fork", providerId: "claude", nativeRef: "fork-ref", cwd });
    const bound = inputForRunner(root, new SessionRepository(root).getById("fork")!, { text: "next" }); expect(bound).toMatchObject({ nativeRef: "fork-ref" }); expect("forkFrom" in bound).toBe(false);
  });
  test("Codex 档位读原生线程设置，只有明确要求且匹配父档时才通过首轮快照继承", async () => {
    const root = fresh(), home = join(root, "home"), dir = join(home, "sessions", "2026", "12", "26");
    mkdirSync(dir, { recursive: true });
    const ref = "00000000-0000-4000-8000-0000000000aa", file = join(dir, `rollout-2026-12-26-${ref}.jsonl`);
    const model = "gpt-5.5";
    const repo = new SessionRepository(root);
    repo.reserve({ taskId: "origin", providerId: "codex", cwd: root, providerHome: home, model });
    repo.bind({ taskId: "origin", providerId: "codex", nativeRef: ref, cwd: root, providerHome: home });
    const service = new KernelSessionService(root, { roots: [root] }, { require() {} } as any);
    const grants = { roots: [root], access: "workspace" as const };
    const previous = cfg.providers.codex.fork;
    try {
      cfg.providers.codex.fork = true;
      writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: model, visibility: "list", service_tiers: [{ id: "priority" }] }] }));
      writeFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id: ref, thread_settings: { service_tier: "priority" } } }) + "\n");
      expect((await service.states(["origin"])).get("origin")?.codexServiceTier).toBeUndefined();
      expect((await service.state("origin")).codexServiceTier).toBe("priority");
      expect((await service.states(["origin"])).get("origin")?.codexServiceTier).toBe("priority");
      await expect(service.fork("origin", { taskId: "stale", inheritCodexServiceTier: "default" }, grants)).rejects.toMatchObject({ code: "SESSION_FORK_TIER_CHANGED" });
      expect(repo.getByTaskId("stale")).toBeFalsy();
      await service.fork("origin", { taskId: "regular" }, grants);
      expect(inputForRunner(root, repo.getByTaskId("regular")!, { text: "go" })).not.toHaveProperty("forkServiceTier");
      await service.fork("origin", { taskId: "fork", inheritCodexServiceTier: "priority" }, grants);
      expect((await service.state("fork")).codexServiceTier).toBeUndefined();
      expect(inputForRunner(root, repo.getByTaskId("fork")!, { text: "go" })).toMatchObject({ forkFrom: ref, forkServiceTier: "priority" });
      repo.bind({ taskId: "fork", providerId: "codex", nativeRef: "00000000-0000-4000-8000-0000000000bb", providerHome: home, cwd: root });
      expect(inputForRunner(root, repo.getByTaskId("fork")!, { text: "next" })).not.toHaveProperty("forkServiceTier");
    } finally { cfg.providers.codex.fork = previous; }
  });
  test("分叉首轮经 Runner 以 start-run 携带 forkFrom，session-updated 绑定新 ref 后原会话仍是原 ref", async () => {
    const root = fresh(), { cwd } = origin(root), calls: { kind: string; input: string }[] = [];
    const provider: RunnerProvider = { async *execute(command, input) { calls.push({ kind: command.kind, input }); const base = { commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
      yield { ...base, eventId: `${command.commandId}:start`, type: "started", at: "2026-10-09T00:00:01.000Z" }; yield { ...base, eventId: `${command.commandId}:native`, type: "session-updated", at: "2026-10-09T00:00:02.000Z", nativeRef: "fork-native", payload: JSON.stringify({ nativeRef: "fork-native" }) }; yield { ...base, eventId: `${command.commandId}:done`, type: "completed", at: "2026-10-09T00:00:03.000Z" }; } };
    const server = new RunnerServer(root, () => provider); server.start();
    try {
      const service = new KernelSessionService(root, { roots: [root] }); await service.fork("origin", { taskId: "fork" }, { roots: [root], access: "workspace" });
      await service.send("fork", { text: "hello fork" }); await Bun.sleep(150);
      expect(calls[0]!.kind).toBe("start-run"); expect(JSON.parse(calls[0]!.input)).toMatchObject({ text: "hello fork", cwd, forkFrom: "origin-ref" });
      const repo = new SessionRepository(root); expect(repo.getById("fork")).toMatchObject({ nativeRef: "fork-native", fork: { pending: false } }); expect(repo.getById("origin")?.nativeRef).toBe("origin-ref");
    } finally { server.stop(); }
  });
  test("拒绝：原会话没跑完过一轮 / codex 未开开关 / codebuddy 不支持 / 目录超出授权", async () => {
    const root = fresh(), runner: any = { require: (providerId: "claude" | "codex" | "codebuddy", capability: any) => { if (!PROVIDER_CAPABILITIES[providerId].has(capability)) throw new KernelSessionPolicyError("PROVIDER_CAPABILITY_UNSUPPORTED", "unsupported"); } };
    const fresh1 = join(root, "fresh"); mkdirSync(fresh1); new SessionRepository(root).reserve({ taskId: "no-ref", providerId: "claude", cwd: fresh1 });
    const service = new KernelSessionService(root, { roots: [root] }, runner), grants = { roots: [root], access: "workspace" as const };
    await expect(service.fork("no-ref", { taskId: "f1" }, grants)).rejects.toMatchObject({ code: "SESSION_FORK_NATIVE_REF_REQUIRED" });
    for (const [providerId, code] of [["codex", "SESSION_FORK_UNSUPPORTED"], ["codebuddy", "PROVIDER_CAPABILITY_UNSUPPORTED"]] as const) {
      const r = fresh(); origin(r, providerId); const previous = cfg.providers?.codex?.fork; if (cfg.providers?.codex) cfg.providers.codex.fork = false;
      try { await expect(new KernelSessionService(r, { roots: [r] }, runner).fork("origin", { taskId: "f" }, { roots: [r], access: "workspace" })).rejects.toMatchObject({ code }); expect(new SessionRepository(r).getById("f")).toBeNull(); }
      finally { if (cfg.providers?.codex) cfg.providers.codex.fork = previous; }
    }
    const r2 = fresh(); origin(r2); const outside = fresh();
    await expect(new KernelSessionService(r2, { roots: [outside] }, runner).fork("origin", { taskId: "f" }, { roots: [outside], access: "workspace" })).rejects.toThrow();
    expect(new SessionRepository(r2).getById("f")).toBeNull();
  });
});

describe("onRunnerTurnTerminal 终态事件唤醒", () => {
  test("任务 turn 到达终态触发一次回调；控制命令不触发业务回报唤醒", async () => {
    const root = fresh(); seed(root);
    const seen: { root: string; kind: string; commandId: string }[] = [];
    onRunnerTurnTerminal((r, info) => { if (r === root) seen.push({ root: r, kind: info.kind, commandId: info.commandId }); });
    const provider: RunnerProvider = {
      async *execute(command) {
        const base = { commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:s`, type: "started", at: new Date().toISOString() };
        yield { ...base, eventId: `${command.commandId}:c`, type: "completed", at: new Date().toISOString() };
      },
    };
    const server = new RunnerServer(root, () => provider); server.start();
    try {
      const service = new KernelSessionService(root, { roots: [root] });
      const sent = await service.send("task", { text: "hello terminal hook" });
      for (let i = 0; i < 60 && !seen.length; i++) await Bun.sleep(15);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ root, kind: "start-run", commandId: sent.commandId });
      // 控制命令（set-options / new-session 等）不该触发任务汇报唤醒
      await service.newSession("task");
      await Bun.sleep(60);
      expect(seen).toHaveLength(1);
    } finally { onRunnerTurnTerminal(null); server.stop(); }
  });

  test("/compact 维护轮不改写 tasks.json 终态/endedAt，也不触发 onRunnerTurnTerminal", async () => {
    const root = fresh(); seed(root);
    const endedAt = "2026-11-30T08:00:00.000Z";
    writeFileSync(join(root, "tasks.json"), JSON.stringify([{
      id: "task", project: "p", projectDir: root, cwd: root, task: "done",
      mode: "agy-bg", engine: true, startedAt: "2026-11-30T07:00:00.000Z", endedAt,
      status: "exited", exitCode: 0, commandId: "orig-cmd", runId: "orig-run",
    }]));
    const seen: string[] = [];
    onRunnerTurnTerminal((r, info) => { if (r === root) seen.push(info.commandId); });
    const provider: RunnerProvider = {
      async *execute(command) {
        const base = { commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:s`, type: "started", at: new Date().toISOString() };
        yield { ...base, eventId: `${command.commandId}:c`, type: "completed", at: new Date().toISOString() };
      },
    };
    const server = new RunnerServer(root, () => provider); server.start();
    try {
      const service = new KernelSessionService(root, { roots: [root] });
      const res = await service.send("task", { text: "/compact", clientMutationId: "compact:task:1", solo: true });
      const bridge = new SessionRunnerBridgeStore(root);
      for (let i = 0; i < 60 && !bridge.isTerminal(res.commandId!); i++) await Bun.sleep(15);
      expect(bridge.isTerminal(res.commandId!)).toBe(true);
      await Bun.sleep(40);
      expect(seen).toHaveLength(0);
      const task = JSON.parse(readFileSync(join(root, "tasks.json"), "utf8"))[0];
      expect(task).toMatchObject({ status: "exited", exitCode: 0, endedAt, commandId: "orig-cmd", runId: "orig-run" });
    } finally { onRunnerTurnTerminal(null); server.stop(); }
  });

  test("自动 /compact 投影为轻量 system(name=compact) 分隔线（不画用户气泡、不推进 lastActivityAt/turn），手动 /compact 保持用户轮", async () => {
    const root = fresh(); seed(root);
    const bridge = new SessionRunnerBridgeStore(root);
    const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    const bizInput = JSON.stringify({ text: "盘点置顶与需要我", images: [] });
    bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: bizInput, clientMutationId: "dispatch:task", identity: { commandId: "c-biz", runId: "r-biz" } });
    commands.accept({ commandId: "c-biz", kind: "start-run", runId: "r-biz", sessionId: "task", providerId: "claude", input: bizInput }, "2026-12-08T02:52:44.000Z");
    events.append({ eventId: "e-1", type: "started", at: "2026-12-08T02:52:45.000Z", commandId: "c-biz", runId: "r-biz", sessionId: "task", providerId: "claude" });
    events.append({ eventId: "e-2", type: "message-completed", at: "2026-12-08T03:00:27.000Z", commandId: "c-biz", runId: "r-biz", sessionId: "task", providerId: "claude", payload: JSON.stringify({ role: "assistant", text: "盘点完成" }) });
    events.append({ eventId: "e-3", type: "completed", at: "2026-12-08T03:00:27.607Z", commandId: "c-biz", runId: "r-biz", sessionId: "task", providerId: "claude" });
    bridge.advance("c-biz", 3, true);

    // 1) 自动 /compact 进行中：不闪 running、分隔线显示正在压缩、lastActivityAt 停在业务轮
    const autoInput = JSON.stringify({ text: "/compact", images: [] });
    bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "resume-run", serializedInput: autoInput, clientMutationId: "compact:task:1", identity: { commandId: "c-auto", runId: "r-auto" } });
    commands.accept({ commandId: "c-auto", kind: "resume-run", runId: "r-auto", sessionId: "task", providerId: "claude", input: autoInput }, "2026-12-08T03:01:06.287Z");
    events.append({ eventId: "e-4", type: "started", at: "2026-12-08T03:01:06.388Z", commandId: "c-auto", runId: "r-auto", sessionId: "task", providerId: "claude" });
    const service = new KernelSessionService(root, { roots: [root] });
    const mid = service.projectForIndex("task")!.state;
    expect(mid.turn).toBe("idle");
    expect(mid.lastActivityAt).toBe(Date.parse("2026-12-08T03:00:27.607Z"));
    expect(mid.messages.map((m) => [m.role, m.name ?? null, m.text])).toEqual([
      ["user", "command:c-biz", "盘点置顶与需要我"],
      ["assistant", null, "盘点完成"],
      ["system", "compact", "系统正在自动压缩上下文…"],
    ]);

    // 2) 自动 /compact 完成：分隔线切到已完成，经 projectHandoffChain 对外仍保留 system(name=compact)
    events.append({ eventId: "e-5", type: "provider-notice", at: "2026-12-08T03:02:06.471Z", commandId: "c-auto", runId: "r-auto", sessionId: "task", providerId: "claude", payload: JSON.stringify({ category: "compact_ok" }) });
    events.append({ eventId: "e-6", type: "completed", at: "2026-12-08T03:02:06.471Z", commandId: "c-auto", runId: "r-auto", sessionId: "task", providerId: "claude" });
    bridge.advance("c-auto", 6, true);
    const doneState = await service.state("task");
    expect(doneState.turn).toBe("idle");
    expect(doneState.lastActivityAt).toBe(Date.parse("2026-12-08T03:00:27.607Z"));
    expect(doneState.messages.map((m) => [m.role, m.name ?? null, m.text])).toEqual([
      ["user", null, "盘点置顶与需要我"],
      ["assistant", null, "盘点完成"],
      ["system", "compact", "系统已自动压缩上下文"],
    ]);

    // 3) 手动 /compact（无 compact: 前缀）：仍按用户主动发送保留 user 气泡
    const manualInput = JSON.stringify({ text: "/compact", images: [] });
    bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "resume-run", serializedInput: manualInput, clientMutationId: "ui-manual-1", identity: { commandId: "c-manual", runId: "r-manual" } });
    commands.accept({ commandId: "c-manual", kind: "resume-run", runId: "r-manual", sessionId: "task", providerId: "claude", input: manualInput }, "2026-12-08T03:05:00.000Z");
    events.append({ eventId: "e-7a", type: "started", at: "2026-12-08T03:05:01.000Z", commandId: "c-manual", runId: "r-manual", sessionId: "task", providerId: "claude" });
    events.append({ eventId: "e-7", type: "completed", at: "2026-12-08T03:05:10.000Z", commandId: "c-manual", runId: "r-manual", sessionId: "task", providerId: "claude" });
    bridge.advance("c-manual", 2, true);
    const afterManual = await service.state("task");
    expect(afterManual.messages.at(-1)).toMatchObject({ role: "user", text: "/compact" });
  });
});

describe("投影磁盘快照与并发 state() 单飞合并", () => {
  test("中大会话终态投影自动落盘：新服务冷读直接命中磁盘快照（rebuilds=0），新事件或快照损坏自动回退重算", async () => {
    const root = fresh(); seed(root);
    const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "big-cmd", kind: "start-run", runId: "big-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text: "hello" }) });
    events.append({ eventId: "big-d", type: "dispatching", at: "2026-12-01T00:00:00.000Z", commandId: "big-cmd", runId: "big-run", sessionId: "task", providerId: "claude" });
    events.append({ eventId: "big-s", type: "started", at: "2026-12-01T00:00:01.000Z", commandId: "big-cmd", runId: "big-run", sessionId: "task", providerId: "claude" });
    for (let i = 0; i < 102; i++) {
      events.append({ eventId: `big-delta-${i}`, type: "delta", at: `2026-12-01T00:00:02.${String(i).padStart(3, "0")}Z`, commandId: "big-cmd", runId: "big-run", sessionId: "task", providerId: "claude", payload: JSON.stringify(`c${i} `) });
    }
    events.append({ eventId: "big-mc", type: "message-completed", at: "2026-12-01T00:00:03.000Z", commandId: "big-cmd", runId: "big-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ role: "assistant", text: "final answer" }) });
    events.append({ eventId: "big-end", type: "completed", at: "2026-12-01T00:00:04.000Z", commandId: "big-cmd", runId: "big-run", sessionId: "task", providerId: "claude" });

    const s1 = new KernelSessionService(root, { roots: [root] });
    const st1 = await s1.state("task");
    expect(st1.messages.some((m) => m.role === "assistant" && m.text === "final answer")).toBe(true);
    expect(s1.projectionStatsForTest().rebuilds).toBe(1);

    // 模拟 daemon 重启 / LRU 淘汰：全新实例冷读应直接命中磁盘快照，不触发 rebuild
    const s2 = new KernelSessionService(root, { roots: [root] });
    const st2 = await s2.state("task");
    expect(st2.messages).toEqual(st1.messages);
    expect(s2.projectionStatsForTest().rebuilds).toBe(0);

    // 破坏磁盘快照内容：全新实例应静默回退重算且结果一致
    const cacheDir = join(root, "runner", "projection-cache");
    const key = new Bun.CryptoHasher("sha256").update("task").digest("hex");
    writeFileSync(join(cacheDir, `${key}.json`), "{broken json");
    const s3 = new KernelSessionService(root, { roots: [root] });
    const st3 = await s3.state("task");
    expect(st3.messages).toEqual(st1.messages);
    expect(s3.projectionStatsForTest().rebuilds).toBe(1);
  });

  test("并发调用 state(id) 合并为一次执行且返回互不污染的副本", async () => {
    const root = fresh(); seed(root);
    const bridge = new SessionRunnerBridgeStore(root);
    bridge.reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: JSON.stringify({ text: "hi", images: [] }), identity: { commandId: "sf-cmd", runId: "sf-run" } });
    let syncCalls = 0;
    const runner: any = {
      syncCommand: async () => { syncCalls++; await Bun.sleep(25); return [{ sequence: 1, type: "completed" }]; },
    };
    const service = new KernelSessionService(root, { roots: [root] }, runner);
    const [a, b] = await Promise.all([service.state("task"), service.state("task")]);
    expect(syncCalls).toBe(1);
    a.messages.push({ role: "user", text: "mutated" } as any);
    expect(b.messages.some((m) => m.text === "mutated")).toBe(false);
  });

  test("readStableRunnerSnapshot 在 journal 文件指纹未变时复用快照，追加事件后自动失效", () => {
    const root = fresh(); seed(root);
    clearStableRunnerSnapshotCache(root);
    const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "snap-cmd", kind: "start-run", runId: "snap-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text: "hello" }) });
    events.append({ eventId: "snap-1", type: "started", at: "2026-12-01T00:00:01.000Z", commandId: "snap-cmd", runId: "snap-run", sessionId: "task", providerId: "claude" });

    const s1 = readStableRunnerSnapshot(root);
    const s2 = readStableRunnerSnapshot(root);
    expect(s2).toBe(s1);
    expect(s1.events).toHaveLength(1);

    events.append({ eventId: "snap-2", type: "completed", at: "2026-12-01T00:00:02.000Z", commandId: "snap-cmd", runId: "snap-run", sessionId: "task", providerId: "claude" });
    const s3 = readStableRunnerSnapshot(root);
    expect(s3).not.toBe(s1);
    expect(s3.events).toHaveLength(2);
    clearStableRunnerSnapshotCache(root);
  });

  test("readStableRunnerSnapshot 原地追加时增量写时复制分桶，未受影响会话复用旧数组；归档换 inode 后完整重建", () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
    const repo = new SessionRepository(root);
    repo.reserve({ taskId: "cow-a", providerId: "claude", cwd });
    repo.reserve({ taskId: "cow-b", providerId: "claude", cwd });
    clearStableRunnerSnapshotCache(root);
    const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "ca-1", kind: "start-run", runId: "ra-1", sessionId: "cow-a", providerId: "claude", input: JSON.stringify({ text: "a1" }) }, "2026-01-01T00:00:00.000Z");
    commands.accept({ commandId: "cb-1", kind: "start-run", runId: "rb-1", sessionId: "cow-b", providerId: "claude", input: JSON.stringify({ text: "b1" }) }, "2026-06-01T00:00:00.000Z");
    events.append({ eventId: "ea-1", type: "started", at: "2026-01-01T00:00:01.000Z", commandId: "ca-1", runId: "ra-1", sessionId: "cow-a", providerId: "claude" });
    events.append({ eventId: "eb-1", type: "started", at: "2026-06-01T00:00:01.000Z", commandId: "cb-1", runId: "rb-1", sessionId: "cow-b", providerId: "claude" });

    const s1 = readStableRunnerSnapshot(root);
    const bucketA1 = s1.bySession.get("cow-a")!;
    const bucketB1 = s1.bySession.get("cow-b")!;
    expect(bucketA1.map((e) => e.eventId)).toEqual(["ea-1"]);
    expect(bucketB1.map((e) => e.eventId)).toEqual(["eb-1"]);

    // 仅给 cow-a 追加终态事件：cow-b 的分桶必须零拷贝复用旧数组引用，且 s1 的 cow-a 旧分桶不可被原地篡改
    events.append({ eventId: "ea-2", type: "completed", at: "2026-01-01T00:00:02.000Z", commandId: "ca-1", runId: "ra-1", sessionId: "cow-a", providerId: "claude" });
    const s2 = readStableRunnerSnapshot(root);
    expect(s2.bySession.get("cow-b")).toBe(bucketB1);
    expect(s2.bySession.get("cow-a")).not.toBe(bucketA1);
    expect(s2.bySession.get("cow-a")!.map((e) => e.eventId)).toEqual(["ea-1", "ea-2"]);
    expect(bucketA1.map((e) => e.eventId)).toEqual(["ea-1"]);
    expect(s2.commands.get("ca-1")?.commandId).toBe("ca-1");

    // 归档重写 events.jsonl（换 inode）：cow-a 被搬进 archive，快照必须全量重建并去掉 cow-a 的热分桶
    expect(archiveRunnerEvents(root, { retentionDays: 3, now: new Date("2026-06-02T00:00:00.000Z") }).archived).toBe(2);
    const s3 = readStableRunnerSnapshot(root);
    expect(s3.events.map((e) => e.eventId)).toEqual(["eb-1"]);
    expect(s3.bySession.get("cow-a")).toBeUndefined();
    expect(s3.bySession.get("cow-b")?.map((e) => e.eventId)).toEqual(["eb-1"]);
    clearStableRunnerSnapshotCache(root);
  });

  test("同引擎就地切模型时，若新模型不支持旧思考深度且未显式给新档位，自动清除旧档位而不误报冲突（含 runner-consumer 重放）", async () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
    const repo = new SessionRepository(root);
    repo.reserve({ taskId: "codex-reconf", providerId: "codex", cwd, model: "gpt-6-astra", effort: "ultra" });
    const submitted: { kind: string; input: any; cmd: any }[] = [];
    const runner: any = {
      require: () => {},
      syncCommand: async () => [],
      waitTerminal: async () => [],
      submit: async (_taskId: string, _s: any, kind: string, input: any, cmd: any) => {
        submitted.push({ kind, input, cmd });
        return { commandId: cmd.commandId, runId: cmd.runId };
      },
    };
    const service = new KernelSessionService(root, { roots: [root] }, runner);
    const res = await service.reconfigure("codex-reconf", { model: "gpt-5.5" });
    expect(res).toMatchObject({ model: "gpt-5.5" });
    expect(res.effort).toBeUndefined();
    expect(submitted.map(({ kind, input }) => ({ kind, input }))).toEqual([{ kind: "set-options", input: { model: "gpt-5.5", effort: null } }]);
    const saved = repo.getByTaskId("codex-reconf");
    expect(saved?.model).toBe("gpt-5.5");
    expect(saved?.effort).toBeUndefined();

    // 真实 Runner 完成事件回放（runner-consumer.ts）：即便从旧状态（gpt-6-astra/ultra）重放 set-options(effort: null) 也不得报 CONTROL_GRANT_INVALID
    const replayRoot = fresh(), replayCwd = join(replayRoot, "repo"); mkdirSync(replayCwd);
    const replayRepo = new SessionRepository(replayRoot);
    replayRepo.reserve({ taskId: "codex-replay", providerId: "codex", cwd: replayCwd, model: "gpt-6-astra", effort: "ultra" });
    const commands = new RunnerCommandJournal(replayRoot), events = new RunnerEventJournal(replayRoot);
    new SessionRunnerBridgeStore(replayRoot).reserve({
      taskId: "codex-replay", sessionId: "codex-replay", providerId: "codex", kind: "set-options",
      serializedInput: JSON.stringify({ model: "gpt-5.5", effort: null }),
      identity: { commandId: "opt-clear", runId: "opt-run" },
    });
    commands.accept({ commandId: "opt-clear", kind: "set-options", runId: "opt-run", sessionId: "codex-replay", providerId: "codex", input: JSON.stringify({ model: "gpt-5.5", effort: null }) });
    events.append({ eventId: "opt-s", type: "started", at: "2026-12-06T00:00:01.000Z", commandId: "opt-clear", runId: "opt-run", sessionId: "codex-replay", providerId: "codex" });
    const done = events.append({ eventId: "opt-c", type: "completed", at: "2026-12-06T00:00:02.000Z", commandId: "opt-clear", runId: "opt-run", sessionId: "codex-replay", providerId: "codex" }).record;
    projectRunnerEvent(replayRoot, "codex-replay", done);
    expect(replayRepo.getByTaskId("codex-replay")?.model).toBe("gpt-5.5");
    expect(replayRepo.getByTaskId("codex-replay")?.effort).toBeUndefined();
  });

  test("loadState() 在 dispatching 窗口即返回 running 并复用稳定快照，后续新事件立即可见", async () => {
    const root = fresh(); seed(root);
    const commands = new RunnerCommandJournal(root), events = new RunnerEventJournal(root);
    commands.accept({ commandId: "cold-cmd", kind: "start-run", runId: "cold-run", sessionId: "task", providerId: "claude", input: JSON.stringify({ text: "冷启动首问" }) }, "2026-12-11T07:16:29.367Z");
    events.append({ eventId: "cold-d", type: "dispatching", at: "2026-12-11T07:16:29.398Z", commandId: "cold-cmd", runId: "cold-run", sessionId: "task", providerId: "claude" });

    const service = new KernelSessionService(root, { roots: [root] });
    const mid = await service.state("task");
    expect(mid.turn).toBe("running");
    expect(mid.alive).toBe(true);
    expect(mid.messages.at(-1)).toMatchObject({ role: "user", text: "冷启动首问" });

    events.append({ eventId: "cold-s", type: "started", at: "2026-12-11T07:16:35.974Z", commandId: "cold-cmd", runId: "cold-run", sessionId: "task", providerId: "claude" });
    events.append({ eventId: "cold-m", type: "message-completed", at: "2026-12-11T07:16:40.000Z", commandId: "cold-cmd", runId: "cold-run", sessionId: "task", providerId: "claude", payload: JSON.stringify({ role: "assistant", text: "已收到" }) });
    events.append({ eventId: "cold-c", type: "completed", at: "2026-12-11T07:16:41.000Z", commandId: "cold-cmd", runId: "cold-run", sessionId: "task", providerId: "claude" });

    const done = await service.state("task");
    expect(done.turn).toBe("idle");
    expect(done.messages.at(-1)).toMatchObject({ role: "assistant", text: "已收到" });
  });

  test("send() 前置校验工作目录存活：目录被清理后同步抛出 SESSION_CWD_UNAVAILABLE 且不写入 bridge/队列/Runner，sessionError 映射为 409", async () => {
    const root = fresh();
    const { cwd } = seed(root);
    rmSync(cwd, { recursive: true, force: true });
    let submitted = 0;
    const runner: any = {
      require: () => {},
      submit: async () => { submitted++; return { commandId: "c", runId: "r" }; },
      syncCommand: async () => [],
    };
    const service = new KernelSessionService(root, { roots: [root] }, runner);
    let caught: any = null;
    try {
      await service.send("task", { text: "咋样了" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(KernelSessionPolicyError);
    expect(caught.code).toBe("SESSION_CWD_UNAVAILABLE");
    expect(caught.message).toContain("会话工作目录已不存在");
    expect(submitted).toBe(0);
    expect(new SessionRunnerBridgeStore(root).list("task")).toHaveLength(0);
    expect(new SessionInputQueueStore(root).list("task")).toHaveLength(0);

    const { sessionError } = await import("../../workbench.ts");
    const res = sessionError(caught);
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body).toMatchObject({ ok: false, errorCode: "SESSION_CWD_UNAVAILABLE" });
    expect(body.msg).toContain("会话工作目录已不存在");
  });
});
