import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 单独进程隔离 DATA、HOME、角色库、Runner socket 与 Git 工作树。模型和发布两端使用桩。
test("七节点经过真实派发、Runner 和命令回收，Owner 的研发/自测各用指定模型，QA 检出研发提交", async () => {
  const root = (realpathSync.native ?? realpathSync)(mkdtempSync(join(tmpdir(), "ow-rd-")));
  try {
    const repo = join(root, "repo"), data = join(root, "data");
    mkdirSync(join(repo, "src"), { recursive:true });
    mkdirSync(data);
    writeFileSync(join(repo, "src/example.ts"), "old\n");
    writeFileSync(join(repo, "verify.sh"), "#!/bin/bash\ngrep -q new src/example.ts\n", { mode:0o755 });
    for (const args of [["init","-b","master"], ["config","core.autocrlf","false"], ["config","user.name","Test"], ["config","user.email","test@example.invalid"],
      ["config","commit.gpgsign","false"], ["config","core.hooksPath","/dev/null"], ["add","."], ["commit","-m","init"]]) {
      expect(Bun.spawnSync(["git","-C",repo,...args]).exitCode).toBe(0);
    }
    const script = `
      import assert from "node:assert/strict";
      import { join } from "node:path";
      import { readFileSync, writeFileSync } from "node:fs";
      import { cfg, DATA } from "./util.ts";
      import { RunnerServer } from "./runner/server.ts";
      import { createRole, useVaultForTest } from "./roles.ts";
      import { Workflows } from "./workflows/engine.ts";
      import { steps } from "./workflows/model.ts";
      import { start, poll } from "./workflows/execution.ts";
      import { publish } from "./workflows/projection.ts";
      import { actionStateById, listActions } from "./actions.ts";
      import { chooseActionOption } from "./action-choice.ts";
      import { workflowRoute } from "./workflows/runtime.ts";
      import { isHumanOnlyRoute } from "./server.ts";
      import { loadTasks } from "./dispatch.ts";
      import { agentToolsFile } from "./agent-tools.ts";
      import { handleAgentMcp } from "./agent-mcp.ts";
      const home = process.env.HOME, dir = join(home,"repo");
      cfg.dispatch.worktreeRoot = join(home, "trees");
      cfg.architecture.allowedRoots = [home];
      cfg.labs = { rooms:true };
      useVaultForTest(join(DATA, "vault"), [""]);
      const roleId = "owner-demo", id = "workflow1", role = createRole({ id:roleId, name:"Owner", scope:"" });
      assert.ok(role.ok,role.msg);
      const models = Object.fromEntries(steps.map(s => [s,{ provider:"claude", model:s === "dev" ? "opus" : "sonnet", effort:"" }]));
      const seen = [];
      let problem;
      const provider = { id:"claude", async *execute(c, raw) {
        const {commandId,runId,sessionId,providerId} = c;
        const event = (type,payload) => ({ commandId,runId,sessionId,providerId,eventId:commandId+":"+type,type,at:new Date().toISOString(),payload });
        yield event("started");
        try {
          const input = JSON.parse(raw);
          let item;
          for (let i=0; i<150; i++) {
            item = flow.byId(id);
            if (item.attempts.at(-1).commandId === commandId) break;
            await Bun.sleep(10);
          }
          const a = item.attempts.at(-1), sha = item.target?.devSha;
          assert.equal(a.commandId,commandId);
          assert.equal(input.options.model,models[a.step].model);
          assert.equal(input.workflowAttemptId,a.id);
          assert.equal(input.options.access,"standard");
          assert.notEqual(input.cwd,dir);
          seen.push(a.op);
          const answer = { status:"pass",summary:"checked",commitSha:sha };
          if (a.op === "spec") answer.criteria=["文本已更新"];
          if (a.op === "dev") {
            const grant = JSON.parse(readFileSync(agentToolsFile(DATA,sessionId),"utf8"));
            const r = await handleAgentMcp(new Request("http://localhost/mcp/agent", {
              method:"POST", headers:{authorization:"Bearer "+grant.token},
              body:JSON.stringify({id:1,method:"tools/call",params:{name:"workflow_files",
                arguments:{action:"replace",path:"src/example.ts",oldText:"old",text:"new"}}})}));
            const result = await r.json();
            assert.ok(result.result && !result.result.isError,JSON.stringify(result));
          }
          if (a.op === "qa") {
            assert.equal(readFileSync(join(input.cwd,"src/example.ts"),"utf8").trim(),"new");
            assert.notEqual(input.cwd,item.target.worktreeDir);
            answer.checks=[{id:"AC-1",status:"pass",evidence:"src/example.ts:1 包含 new"}];
          }
          if (a.op === "assess") Object.assign(answer,{risk:"low",rollback:"恢复旧版"});
          yield event("message-completed",JSON.stringify({text:JSON.stringify(answer)}));
          yield event("completed");
        } catch (e) { problem = e; throw e; }
      }};
      const runner = new RunnerServer(DATA, () => provider);
      const flow = new Workflows(DATA, {
        projects:() => [{roleId,roleName:"Owner",scope:"",project:"repo",dir}], blocked:()=>"",current:()=>true,
        publish:()=>{},dismissed:()=>false,checkModels:async()=>{},log:console.error,
        start: async(x,a) => {
          if (a.op === "preview") return;
          if (a.op === "promote") throw Error("forbidden");
          return start(x,a);
        },
        poll: async(x,a) => a.op === "preview" ?
          { result:{status:"pass",summary:"模拟预发布",candidate:{commit:x.target.devSha}} } : poll(x,a),
      });
      runner.start();
      try {
        await flow.apply({ action:"configure",roleId,models,revision:0 });
        await flow.apply({ action:"draft",roleId,id,revision:0,text:"更新示例" });
        await flow.apply({ action:"submit",id,revision:1,projectRevision:1 });
        for(let i=0; i<300; i++) {
          await flow.tick();
          if (problem) throw problem;
          const x = flow.byId(id);
          if (!["running","queued"].includes(x.status)) break;
          await Bun.sleep(20);
        }
        const x = flow.byId(id);
        assert.equal(x.status,"approval",JSON.stringify([x.status,x.reason,x.attempts.at(-1)]));
        assert.deepEqual(seen,steps);
        assert.equal(isHumanOnlyRoute("POST","/api/workflows"),true);
        const url = "http://localhost/api/workflows";
        assert.equal((await (await workflowRoute(new Request(url))).json()).items[0].roomId,x.roomId);
        cfg.labs.rooms=false;
        assert.equal((await workflowRoute(new Request(url))).status,403);
        cfg.labs.rooms=true;
        publish(x);
        publish(x);
        assert.equal(listActions().filter(a=>a.id===x.actionId).length,1);
        const choose = (source) => chooseActionOption({ id:x.actionId, option:"暂缓上线", source });
        assert.equal((await choose("api")).status,403);
        assert.equal(flow.byId(id).status,"approval");
        assert.equal((await choose("web")).status,200);
        assert.equal(flow.byId(id).status,"blocked");
        assert.equal(actionStateById(x.actionId),"resolved");
        const tasks=loadTasks();
        assert.equal(new Set(tasks.map(t=>t.id)).size,7);
        assert.deepEqual(tasks.filter(t=>t.roleId === roleId).map(t=>t.model).sort(),["opus","sonnet"]);
        assert.equal(readFileSync(join(dir,"src/example.ts"),"utf8").trim(),"old");
      } finally { await runner.stop(); }
    `;
    const childEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: root,
      NODE_ENV: "test",
      OWNWARD_DATA_ROOT: data,
      OWNWARD_CONFIG_ROOT: data,
      OWNWARD_SOURCE_ROOT: join(import.meta.dir, "../.."),
    };
    if (process.platform === "win32") {
      childEnv.USERPROFILE = root;
      for (const key of ["SystemRoot", "COMSPEC", "PATHEXT", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)"]) {
        if (process.env[key]) childEnv[key] = process.env[key];
      }
    }
    const processUnderTest = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
      stdout:"ignore", stderr:"pipe", env: childEnv });
    const stderr = await new Response(processUnderTest.stderr).text();
    expect(await processUnderTest.exited, stderr).toBe(0);
  } finally { rmSync(root,{ recursive:true, force:true, maxRetries:5, retryDelay:50 }); }
}, 30000);
