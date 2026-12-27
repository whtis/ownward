import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workflows, releaseChoices, type WorkflowDeps } from "./engine.ts";
import { attemptModel, parseModels, steps, type Attempt, type Item, type Models, type Operation, type Outcome, type Project } from "./model.ts";
import { projectRoom } from "./projection.ts";
import { options } from "./execution.ts";
import { parseResult, prompt } from "./protocol.ts";
import { foldedRoomTaskIds, getRoom, readBlackboard, readTimeline } from "../rooms/store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const project: Project = { dir: "/repo", scope: "private", roleId: "owner-internal", roleName: "Owner", project: "internal" };
const id = "example-request", roleId = project.roleId;
const models = Object.fromEntries(steps.map((step) => [step, { provider: "codex", model: "model-" + step, effort: "" }])) as Models;
const configure = { action: "configure", roleId, revision: 0, models };
const draft = { action: "draft", roleId, id, revision: 0, text: "任务列表支持只看未完成" };
const submit = { action: "submit", id, revision: 1, projectRevision: 1 };
const base = "0".repeat(40);
const sha = (n: number) => String(n).repeat(40);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rd-tests-"));
  roots.push(root);
  const calls: Attempt[] = [], logs: string[] = [];
  let revision = 0;
  const pass = (x: Item, a: Attempt): Outcome => {
    const result: Outcome = { status: "pass", summary: a.op + " 完成" };
    if (a.op === "spec") result.criteria = ["能筛选"];
    if (a.op === "dev") Object.assign(result, { base, files: ["src/list.ts"], target: { repoDir: x.dir, worktreeDir: "/w", branch: "ownward/dev", devSha: sha(++revision) } });
    if (a.op === "qa") result.checks = [{ id: "AC-1", title: "能筛选", status: "pass", evidence: "list.test.ts 通过" }];
    if (a.op === "preview") result.candidate = {
      commit: x.target!.devSha, masterBase: base, ref: "workflow:" + a.id, at: x.updatedAt, url: "http://127.0.0.1:4519",
      buildIdentity: "f".repeat(64), runnerBuildIdentity: "b".repeat(64),
    };
    return result;
  };
  const deps: WorkflowDeps = {
    projects: () => [project], blocked: () => "", checkModels: async () => {}, current: () => true,
    publish: x => { projectRoom(x, root); }, dismissed: () => false, log: msg => logs.push(msg),
    async start(x, a) {
      calls.push(a);
      if (a.op === "verify" || a.op === "promote" || a.op === "preview") return;
      return { taskId: "task-" + a.id, commandId: "cmd-" + a.id, ...attemptModel(x,a) };
    },
    poll: async (x, a) => ({ result: pass(x, a) }),
  };
  let flow = new Workflows(root, deps);
  const item = () => flow.byId(id)!;
  const until = async (ready: (x: Item) => boolean) => {
    for (let i = 0; i < 65; i++) { if (ready(item())) return; await flow.tick(); }
    throw Error(JSON.stringify([item(), logs]));
  };
  return {
    get flow() { return flow; }, calls, logs, root, item, deps, pass, until,
    restart() { flow.stop(); flow = new Workflows(root, deps); },
    async begin() { await flow.apply(configure); await flow.apply(draft); await flow.apply(submit); },
  };
}

test("草稿不派发，重复提交同一版本仅一室，新模板不影响运行中的逐节点模型", async () => {
  const f = fixture();
  expect(() => parseModels({ ...models, qa: { ...models.qa, model: "auto" } })).toThrow();
  await f.flow.apply(draft);
  await f.flow.apply(draft);
  await f.flow.tick();
  expect(f.calls).toHaveLength(0);
  expect(f.item().roomId).toBeUndefined();
  await expect(f.flow.apply(submit)).rejects.toThrow();
  await f.flow.apply(configure);
  await expect(f.flow.apply({ ...submit, projectRevision: 0 })).rejects.toThrow();
  await Promise.all([f.flow.apply(submit), f.flow.apply(submit)]);
  const room = f.item().roomId;
  await f.flow.apply({ ...configure, revision: 1, models: { ...models, dev: models.qa } });
  await f.until(x => x.status === "approval");
  expect(f.item().roomId).toBe(room);
  expect(f.flow.snapshot().items).toHaveLength(1);
  const option = (op: Operation) => options(f.item(), f.calls.find(a => a.op === op)!, sha(1));
  expect(option("dev")).toMatchObject({ role: roleId, model: "model-dev", permission: "safe", roomSeat: "dev" });
  expect(option("test")).toMatchObject({ role: roleId, model: "model-test", roomSeat: "guest", checkoutRef: sha(1) });
  expect(option("qa")).toMatchObject({ role: "none", model: "model-qa", roomSeat: "qa", checkoutRef: sha(1) });
  expect(f.calls.map(a => a.op)).toEqual(["intake","spec","dev","verify","test","qa","preview","assess","release"]);
  expect(f.logs).toEqual([]);
});

test("重启只查原命令，只有用户放行当前 SHA 后才提升，待实际回执后结束", async () => {
  const f = fixture();
  await f.begin();
  await Promise.all([f.flow.tick(), f.flow.tick()]);
  const a = f.item().attempts[0];
  expect(f.flow.active(a.id, f.item().roomId!, a.taskId!, a.commandId!)).toBe(true);
  expect(f.flow.active(a.id, f.item().roomId!, a.taskId!, "other")).toBe(false);
  f.restart();
  await f.until(x => x.status === "approval");
  const x = f.item();
  expect(f.calls.filter(a => a.op === "intake")).toHaveLength(1);
  expect(f.flow.active(a.id, x.roomId!, a.taskId!, a.commandId!)).toBe(false);
  const count = readTimeline(x.roomId!, { dataRoot: f.root }).length;
  f.deps.publish(x);
  expect(readTimeline(x.roomId!, { dataRoot: f.root })).toHaveLength(count);
  expect(getRoom(x.roomId!, f.root)?.autoShipAfterQa).toBe(false);
  expect(foldedRoomTaskIds(f.root, true).size).toBe(7);
  expect(readBlackboard(x.roomId!, f.root).qaReport?.commitSha).toBe(sha(1));
  for (const via of ["vertical", "api"] as const) expect(() => f.flow.handleReleaseChoice(x.actionId!, releaseChoices[0], via)).toThrow();
  await f.flow.tick();
  expect(f.calls.some(a => a.op === "promote")).toBe(false);
  f.flow.handleReleaseChoice(x.actionId!, releaseChoices[0], "web");
  expect(() => f.flow.handleReleaseChoice(x.actionId!, releaseChoices[0], "web")).toThrow();
  await f.flow.tick();
  f.restart();
  const poll = f.deps.poll;
  f.deps.poll = async () => ({});
  await f.flow.tick();
  expect(f.item().status).toBe("running");
  f.deps.poll = poll;
  await f.flow.tick();
  expect(f.item().status).toBe("done");
  expect(f.item().approved?.sha).toBe(sha(1));
  expect(f.calls.filter(a => a.op === "promote")).toHaveLength(1);
  expect(f.logs).toEqual([]);
});

test("验收失败退回，重新自测、重新验收，旧验收不能用于新提交", async () => {
  const f = fixture();
  await f.begin();
  f.deps.poll = async (x,a) => ({ result: a.op === "qa" && !x.rejects ? { status: "fail", summary: "缺陷" } : f.pass(x,a) });
  await f.until(x => x.status === "approval");
  expect(f.calls.filter(a => a.op === "qa").map(a => a.sha)).toEqual([sha(1),sha(2)]);
  expect(f.calls.filter(a => a.op === "verify").map(a => a.sha)).toEqual([sha(1),sha(2)]);
  expect(f.item().candidate?.commit).toBe(sha(2));
  expect(readBlackboard(f.item().roomId!, f.root).qaReport?.commitSha).toBe(sha(2));
  const old = f.item().actionId!;
  f.flow.handleReleaseChoice(old, releaseChoices[1], "web");
  expect(f.item().status).toBe("blocked");
  expect(f.item().candidate).toBeUndefined();
  await f.flow.apply({ action: "retry", id, revision: f.item().revision, note: "补空状态" });
  await f.until(x => x.status === "approval");
  expect(f.item().candidate?.commit).toBe(sha(3));
  expect(() => f.flow.handleReleaseChoice(old, releaseChoices[0], "web")).toThrow();
});

test("验证连续失败的自动返工限两次，结果不明不自动重试", async () => {
  const f = fixture();
  f.deps.poll = async (x,a) => ({ result: a.op === "verify" ? { status: "fail", summary: "测试断言失败" } : f.pass(x,a) });
  await f.begin();
  await f.until(x => x.status === "blocked");
  expect(f.item().rejects).toBe(2);
  expect(f.calls.filter(a => a.op === "dev")).toHaveLength(3);
  expect(f.calls.some(a => a.op === "qa")).toBe(false);
  f.deps.poll = async () => ({ result: { status: "unknown", summary: "回执丢失" } });
  await f.flow.apply({ action: "retry", id, revision: f.item().revision });
  await f.until(x => x.status === "unknown");
  f.restart(); await f.flow.tick();
  await expect(f.flow.apply({ action: "retry", id, revision: f.item().revision })).rejects.toThrow();
  expect(f.calls.filter(a => a.op === "dev")).toHaveLength(4);
});

test("人点前及点后漂移均不得提升，暂缓会换卡，旧卡不能复用", async () => {
  for (const when of ["before", "after"]) {
    const f = fixture();
    await f.begin(); await f.until(x => x.status === "approval");
    const first = f.item().actionId!;
    f.flow.handleReleaseChoice(first, releaseChoices[2], "web");
    await f.flow.apply({action:"retry", id, revision:f.item().revision});
    await f.until(x => x.status === "approval");
    const approve = () => f.flow.handleReleaseChoice(f.item().actionId!, releaseChoices[0], "web");
    expect(first).not.toBe(f.item().actionId!);
    if (when === "after") approve();
    f.deps.current = () => false;
    if (when === "before") expect(approve).toThrow();
    await f.flow.tick();
    expect(f.item().status).toBe("blocked");
    expect(f.item().approved).toBeUndefined();
    expect(f.item().target).toBeUndefined();
    expect(f.item().previous?.devSha).toBe(sha(1));
    expect(readBlackboard(f.item().roomId!, f.root).qaReport).toBeNull();
    f.deps.current = () => true;
    await f.flow.apply({ action: "retry", id, revision: f.item().revision });
    await f.until(x => x.status === "approval");
    expect(f.item().candidate?.commit).toBe(sha(2));
    expect(f.calls.filter(a => a.op === "qa")).toHaveLength(2);
    expect(f.calls.some(a => a.op === "promote")).toBe(false);
  }
});

test("格式错误、错版、漏项、高风险都停下，QA 单项失败优先于总体通过", async () => {
  const f = fixture();
  await f.begin(); await f.until(x => x.status === "approval");
  const x = f.item(), qa = f.calls.find(a => a.op === "qa")!;
  const data = { status: "pass", summary: "ok", commitSha: qa.sha, checks: [{id:"AC-1",status:"pass",evidence:"list:23"}] };
  for (const bad of ["garbage", { ...data, checks: [] }, { ...data, commitSha: sha(2) }, { ...data, checks:[{id:"AC-1",status:"pass",evidence:""}]}]) {
    expect(() => parseResult(x, qa, JSON.stringify(bad))).toThrow();
  }
  expect(parseResult(x,qa,JSON.stringify({ ...data, checks:[{...data.checks[0],status:"fail"}] })).status).toBe("fail");
  const assess = f.calls.find(a => a.op === "assess")!;
  expect(parseResult(x, assess, JSON.stringify({ ...data, risk:"high", rollback:"回退" })).status).toBe("blocked");
});

const plan = { action:"savePlan", roleId, id:"plan-0001", revision:0, name:"文档复核", nodes:[
  { name:"研发", instruction:"整理目标", model:models.dev, op:"dev" },
  { name:"上线", instruction:"复核目标", model:models.test, op:"promote" },
] };
test("自定义流程逐节点只读，固定版本与配置，重启重试不重跑上游，不创建放行卡", async () => {
  const f = fixture();
  let reads = 0;
  f.deps.readHead = async () => sha(++reads);
  await f.flow.apply(plan);
  await f.flow.apply(draft);
  await expect(f.flow.apply({ ...submit, planId:"missing-plan" })).rejects.toThrow();
  await f.flow.apply({ ...submit, planId:plan.id });
  await f.flow.apply({ ...plan, revision:1, nodes:plan.nodes.slice(0,1) });
  await f.flow.apply({ action:"deletePlan", roleId, id:plan.id, revision:2 });
  expect(f.flow.snapshot().projects[0].plans).toHaveLength(0);
  await expect(f.flow.apply(plan)).rejects.toThrow();
  await f.flow.tick();
  const x = f.item(), a = x.attempts[0];
  expect(options(x,a,sha(1))).toMatchObject({ model:"model-dev", roomSeat:"spec", role:"none", checkoutRef:sha(1) });
  expect(x.plan?.nodes[0]).not.toHaveProperty("op");
  f.restart();
  const poll = f.deps.poll;
  f.deps.poll = async (i,b) => b.nodeIndex === 1 ? { result:{status:"blocked",summary:"缺少依据"} } : poll(i,b);
  await f.until(i => i.status === "blocked");
  const y = f.item(), b = y.attempts[1];
  expect(prompt(y,b,sha(1),"")).toContain("custom 完成");
  expect(options(y,b,sha(1))).toMatchObject({ model:"model-test", roomSeat:"spec", checkoutRef:sha(1) });
  f.deps.poll = poll;
  await f.flow.apply({action:"retry", id, revision:y.revision, note:"复核目标即可"});
  await f.until(i => i.status === "done");
  expect(reads).toBe(1);
  expect(f.calls.map(t=>[t.op,t.nodeIndex,t.sha])).toEqual([["custom",0,sha(1)],["custom",1,sha(1)],["custom",1,sha(1)]]);
  expect(f.item().actionId).toBeUndefined();
  expect(getRoom(x.roomId!,f.root)?.participants.map(p=>p.mode)).toEqual(["ro"]);
  expect(f.logs).toEqual([]);
});

test("模板输入、版本和预发布阻断", async () => {
  const f = fixture();
  f.deps.blocked = () => "预发布环境不执行工作流";
  for (const nodes of [[], [null], [{}], Array(13).fill(plan.nodes[0]), [{...plan.nodes[0],model:{...models.dev,model:"auto"}}]]) {
    await expect(f.flow.apply({ ...plan, nodes })).rejects.toThrow();
  }
  await f.flow.apply(plan);
  await f.flow.apply(draft);
  await expect(f.flow.apply(plan)).rejects.toThrow();
  await expect(f.flow.apply({...submit, planId:plan.id})).rejects.toThrow("预发布");
  f.deps.blocked = () => "";
  await expect(f.flow.apply({...submit, planId:plan.id, projectRevision:0})).rejects.toThrow();
  expect(f.item().status).toBe("draft");
});

test("飞书消息重投不会覆盖编辑、重开已丢弃或再次提交同一需求", async () => {
  const f = fixture();
  const key = "lark-" + "a".repeat(64);
  await expect(f.flow.apply({ ...draft,id:key })).rejects.toThrow();
  const capture = () => f.flow.captureLark(roleId,key,"原稿");
  capture(); capture();
  await f.flow.tick();
  expect(f.calls).toHaveLength(0);
  expect(f.flow.byId(key)).toMatchObject({ source:"lark", revision:1, status:"draft" });
  await f.flow.apply({...draft,id:key,revision:1});
  capture();
  expect(f.flow.byId(key)?.text).toBe(draft.text);
  await f.flow.apply(configure);
  await f.flow.apply({...submit,id:key,revision:2});
  capture();
  expect(f.flow.snapshot().items).toHaveLength(1);
  expect(f.flow.byId(key)?.status).toBe("queued");
  const other = "lark-" + "b".repeat(64);
  f.flow.captureLark(roleId,other,"另一个草稿");
  await f.flow.apply({action:"cancel",id:other,revision:1});
  f.flow.captureLark(roleId,other,"重复");
  expect(f.flow.byId(other)?.status).toBe("cancelled");
});
