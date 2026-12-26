import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

async function scenario(body: string, allowFullAccess = true) {
  const root = mkdtempSync(join(tmpdir(), "ownward-role-defaults-")), repo = join(root, "repo"), vault = join(root, "vault");
  try {
    mkdirSync(repo); mkdirSync(vault);
    for (const args of [["init", "-q"], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]]) {
      const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "ignore", stderr: "pipe" });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    }
    writeFileSync(join(root, "config.json"), JSON.stringify({ vault: { root: vault }, dispatch: { worktreeRoot: join(root, "worktrees"), autoRole: false, defaults: { provider: "codex", model: "", effort: "" } },
      architecture: { allowedRoots: [root], allowFullAccess }, notify: { macos: false, lark: false } }));
    const script = `
      import {mock} from "bun:test";
      const {cfg,DATA} = await import("./util.ts"), D = await import("./dispatch.ts"), R = await import("./roles.ts"), {SessionRepository} = await import("./sessions/repository.ts");
      const repo=${JSON.stringify(repo)}, vault=${JSON.stringify(vault)}, created=[];
      R.useVaultForTest(vault,[""]);
      const primary=new SessionRepository(DATA),anchor=primary.reserve({taskId:"fixture-anchor",providerId:"claude",cwd:repo});primary.remove(anchor.id);
      const sessions = await import("./session-service.ts");
      mock.module(${JSON.stringify(join(import.meta.dir, "session-service.ts"))},()=>({...sessions,createNewSessionService:()=>({
        create:async(input,grants)=>{created.push({...input,access:grants.access});return new SessionRepository(DATA).reserve({...input,...grants});},
        send:async()=>({commandId:"fixture-command",runId:"fixture-run"})
      })}));
      const OM=await import("./org-main.ts");
      const makeRole=(id,extra={})=>{const result=R.createRole({id,name:id,type:"project",origin:"",primaryProject:id,projects:[id],dirs:[repo],...extra});if(!result.ok)throw new Error(result.msg);return result.role;};
      ${body}
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...process.env, HOME: root,
      OWNWARD_DATA_ROOT: join(root, "data"), OWNWARD_CONFIG_ROOT: root, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("Codex defaults reach direct role dispatch and new org-main; explicit Claude role wins", async () => {
  const out = await scenario(`
    makeRole("owner-default");makeRole("owner-claude",{engine:"claude",model:"sonnet",effort:"high"});
    const task=await D.startWork(repo,"默认任务",{bg:true,worktree:false,role:"owner-default"});
    const org=await OM.ensureOrgMain();
    const claude=await D.startWork(repo,"指定任务",{bg:true,worktree:false,role:"owner-claude"});
    console.log(JSON.stringify({task,org,claude,created}));
  `);
  expect(out.task.mode).toBe("codex-bg");
  expect(out.created.find((s: any) => s.taskId === out.task.id).access).toBe("full-access");
  expect(out.org).toMatchObject({ mode: "codex-bg", kind: "org-main" });
  expect(out.org.model).toBeUndefined();
  expect(out.created.find((s: any) => s.taskId === out.org.id)).toMatchObject({ providerId: "codex" });
  expect(out.created.find((s: any) => s.taskId === out.org.id).model).toBeUndefined();
  expect(out.created.find((s: any) => s.taskId === out.org.id).access).toBe("full-access");
  expect(out.claude).toMatchObject({ mode: "claude-bg", model: "sonnet", effort: "high" });
  expect(out.created.find((s: any) => s.taskId === out.claude.id)).toMatchObject({ providerId: "claude", model: "sonnet", effort: "high" });
});

for (const allowFullAccess of [false, true]) test(`ordinary tasks default to full-access when granted (${allowFullAccess}); explicit safe stays workspace`, async () => {
  const out = await scenario(`
    makeRole("owner-default");
    const base={bg:true,worktree:false,role:"owner-default"};
    const role=await D.startWork(repo,"角色默认",base);
    const safe=await D.startWork(repo,"显式安全",{...base,permission:"safe"});
    const none=await D.startWork(repo,"不用角色",{...base,role:"none"});
    const unbound=await D.startWork(repo,"未匹配角色",{...base,role:"auto"});
    console.log(JSON.stringify({role,safe,none,unbound,created}));
  `, allowFullAccess);
  expect(out.role.roleId).toBe("owner-default");
  for (const item of [out.role, out.none, out.unbound]) expect(out.created.find((s: any) => s.taskId === item.id).access).toBe(allowFullAccess ? "full-access" : "workspace");
  expect(out.created.find((s: any) => s.taskId === out.safe.id).access).toBe("workspace");
  expect(out.none.roleId).toBeUndefined();
  expect(out.unbound.roleId).toBeUndefined();
});

test("scoped dispatch preserves role defaults only for authorized callers, including blank permission", async () => {
  const out = await scenario(`
    makeRole("owner-default");
    const {scopedTasks}=await import("./dev-routes.ts");
    const base={dir:repo,task:"角色任务",bg:true,worktree:false,role:"owner-default"};
    const trusted=scopedTasks([repo],D.DISPATCH_TASK_CAPABILITIES), extension=scopedTasks([repo],["tasks"]);
    const role=await trusted.startWork(base);
    const safe=await trusted.startWork({...base,permission:"safe"});
    const blank=await trusted.startWork({...base,permission:" "});
    const limited=await extension.startWork(base);
    const limitedBlank=await extension.startWork({...base,permission:" "});
    let denied;try{await extension.startWork({...base,permission:"bypass"});}catch(error){denied=error.code;}
    console.log(JSON.stringify({role,safe,blank,limited,limitedBlank,denied,created}));
  `);
  for (const item of [out.role, out.blank]) expect(out.created.find((s: any) => s.taskId === item.id).access).toBe("full-access");
  for (const item of [out.safe, out.limited, out.limitedBlank]) expect(out.created.find((s: any) => s.taskId === item.id).access).toBe("workspace");
  expect(out.denied).toBe("SESSION_ACCESS_NOT_GRANTED");
});

test("internal dispatch follows explicit safe defaults and auto-bound roles use role access", async () => {
  const out = await scenario(`
    makeRole("owner-default");
    const role=await D.dispatchTask({dir:repo,prompt:"内部角色任务",role:"owner-default"});
    cfg.dispatch.defaults.permission="safe";
    const safe=await D.dispatchTask({dir:repo,prompt:"保留显式安全",role:"owner-default"});
    cfg.dispatch.defaults.permission="";cfg.dispatch.autoRole=true;
    const {projectIdentity}=await import("./project-identity.ts");
    const identity=projectIdentity(repo);
    makeRole("owner-auto",{primaryProject:identity.slug,projects:[identity.slug],scope:identity.scope});
    const auto=await D.dispatchTask({dir:repo,prompt:"自动匹配角色"});
    console.log(JSON.stringify({role,safe,auto,created}));
  `);
  expect(out.auto.roleId).toBe("owner-auto");
  for (const item of [out.role, out.auto]) expect(out.created.find((s: any) => s.taskId === item.id).access).toBe("full-access");
  expect(out.created.find((s: any) => s.taskId === out.safe.id).access).toBe("workspace");
});

test("changing defaults preserves existing Claude org-main bindings", async () => {
  const out = await scenario(`
    const base={project:"fixture",projectDir:repo,cwd:repo,task:"old",mode:"claude-bg",model:"opus",engine:true,startedAt:new Date().toISOString(),status:"exited",exitCode:0};
    D.addTask({...base,id:"old-org",kind:"org-main"});
    const store=new SessionRepository(DATA),oldOrg=store.reserve({taskId:"old-org",providerId:"claude",cwd:repo,model:"opus"});
    const org=await OM.ensureOrgMain();
    console.log(JSON.stringify({org,oldOrg:store.getByTaskId("old-org"),created}));
  `);
  expect(out.created).toEqual([]);
  expect(out.org).toMatchObject({ id: "old-org", mode: "claude-bg", model: "opus" });
  expect(out.oldOrg).toMatchObject({ providerId: "claude", model: "opus" });
});

test("今日队列按指定角色创建独立任务，保留重启对账标记并限制工作区权限", async () => {
  const out = await scenario(`
    makeRole("owner-queue");
    const {dispatchQueue:q} = await import("./today/dispatch-queue.ts");
    const batch=q.apply({action:"add",revision:0,dir:repo,roleId:"owner-queue",clientMutationId:"first-batch",prompts:["A","B"]});
    q.apply({action:"resume",revision:batch.revision});
    await q.tick();
    const rows=q.snapshot().items;
    const tasks=rows.map(row=>D.loadTasks().find(t=>t.id===row.taskId));
    const blocked=await D.dispatchTask({dir:repo,prompt:"pi",provider:"pi",permission:"safe",role:"none",dispatchQueueId:"pi-test"}).then(()=>"",e=>e.message);
    console.log(JSON.stringify({rows,tasks,created,blocked}));
  `);
  expect(out.rows.map((r: any) => r.state)).toEqual(["running", "running"]);
  expect(out.created).toHaveLength(2);
  expect(out.tasks[0].cwd).not.toBe(out.tasks[1].cwd);
  for (const [i, task] of out.tasks.entries()) {
    expect(task).toMatchObject({ roleId: "owner-queue", dispatchQueueId: out.rows[i].id, id: out.rows[i].taskId });
    expect(out.created[i]).toMatchObject({ taskId: task.id, access: "workspace" });
  }
  expect(out.blocked).toContain("pi 无法限制工作区权限");
});
