import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

const src = import.meta.dir;

async function runIsolated(
  script: string,
  opts: { config?: Record<string, unknown> } = {},
): Promise<{ out: any; data: string; vault: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "ownward-daily-memory-"));
  const data = join(root, "data"), vault = join(root, "vault");
  await mkdir(data, { recursive: true });
  await mkdir(vault, { recursive: true });
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({
      timezone: "Asia/Shanghai",
      notify: { macos: false, lark: false },
      vault: { root: vault, workRemoteMatch: "acme-corp" },
      memory: { dailyExtract: { enabled: true, time: "00:05", ...(opts.config ?? {}) } },
    }),
  );

  const body = `
    import { mock } from "bun:test";
    const llmCalls = [];
    const notices = [];
    let mockCandidates = [];
    mock.module(${JSON.stringify(join(src, "llm.ts"))}, () => ({
      LLM_ENGINES: ["claude", "codex", "codebuddy", "agy", "pi"],
      llmJson: async (p) => {
        llmCalls.push(p);
        return typeof mockCandidates === "function" ? mockCandidates(p) : { candidates: mockCandidates };
      },
    }));
    mock.module(${JSON.stringify(join(src, "notify.ts"))}, () => ({
      notify: async (text, meta) => { notices.push({ text, meta }); },
    }));
    const RA = await import(${JSON.stringify(join(src, "role-auto.ts"))});
    const r = RA.ensureDomainRole({ name: "业务运营", scope: "work", slug: "biz-ops" });
    if (!r.ok) throw new Error(r.msg);
    const M = await import(${JSON.stringify(join(src, "memory.ts"))});
    const PM = await import(${JSON.stringify(join(src, "project-memory.ts"))});
    ${script}
  `;

  try {
    const proc = Bun.spawn([process.execPath, "-e", body], {
      cwd: join(src, ".."),
      env: {
        ...process.env,
        OWNWARD_SOURCE_ROOT: join(src, ".."),
        OWNWARD_CONFIG_ROOT: root,
        OWNWARD_DATA_ROOT: data,
        OWNWARD_BUILD_IDENTITY: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    return {
      out: JSON.parse(stdout.trim().split("\n").at(-1) || "{}"),
      data,
      vault,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  } catch (e) {
    await rm(root, { recursive: true, force: true });
    throw e;
  }
}

test("每日记忆提取：无证据时不调用模型，且落盘当日标记防止后续重复扫描", async () => {
  const { out, data, cleanup } = await runIsolated(`
    const fs = await import("fs");
    const path = await import("path");
    const inboxDir = path.join(${JSON.stringify("")} || M.ownWorkEvidence ? process.env.OWNWARD_CONFIG_ROOT : "", "vault", "work", "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });
    // 只有 frontmatter 没有实际 ## 条目，且 tasks.json 只有 Shift 自动任务：不算第一人称证据
    fs.writeFileSync(path.join(inboxDir, "2026-12-10.md"), "---\\ndate: 2026-12-10\\n---\\n");
    fs.writeFileSync(path.join(process.env.OWNWARD_DATA_ROOT, "tasks.json"), JSON.stringify([
      { id: "20261210-shft", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "定时例行巡检", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T02:00:00+08:00", shiftJobId: "daily-job" },
    ]));
    const first = await M.sweepDailyMemoryExtract(new Date("2026-12-11T00:10:00+08:00"));
    const second = await M.sweepDailyMemoryExtract(new Date("2026-12-11T01:10:00+08:00"));
    console.log(JSON.stringify({ first, second, calls: llmCalls.length }));
  `);
  try {
    expect(out.first.status).toBe("no_evidence");
    expect(out.first.date).toBe("2026-12-10");
    expect(out.second.status).toBe("already_ran");
    expect(out.calls).toBe(0);
    const state = JSON.parse(readFileSync(join(data, "state.json"), "utf8"));
    expect(state.dailyMemoryExtractDay).toBe("2026-12-10");
  } finally {
    await cleanup();
  }
});

test("每日记忆提取：未到设定时点不触发；到点后同一目标日只执行一次（跨多次轮询不重复调模型）", async () => {
  const { out, data, cleanup } = await runIsolated(`
    const fs = await import("fs");
    const path = await import("path");
    const inboxDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "work", "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, "2026-12-10.md"), "## 15:00 | domain-biz-ops\\n来源: Ownward 任务 \`20261210-dev1\`\\n结论：记忆提取独立运行，不再依赖日报模块。\\n");
    fs.writeFileSync(path.join(process.env.OWNWARD_DATA_ROOT, "tasks.json"), JSON.stringify([
      { id: "20261210-dev1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "拆分记忆提取独立运行", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T14:50:00+08:00", roleProject: "domain-biz-ops", roleScope: "work" },
    ]));
    mockCandidates = [
      { type: "decision", text: "记忆提取独立运行", evidence: "记忆提取独立运行，不再依赖日报模块", project: "domain-biz-ops" },
    ];
    const beforeDue = await M.sweepDailyMemoryExtract(new Date("2026-12-11T00:02:00+08:00"));
    const first = await M.sweepDailyMemoryExtract(new Date("2026-12-11T00:06:00+08:00"));
    const second = await M.sweepDailyMemoryExtract(new Date("2026-12-11T09:30:00+08:00"));
    const third = await M.runDailyMemoryExtract({ date: "2026-12-10" });
    console.log(JSON.stringify({ beforeDue, first, second, third, calls: llmCalls.length }));
  `);
  try {
    expect(out.beforeDue).toBeNull();
    expect(out.first).toMatchObject({ status: "extracted", date: "2026-12-10", recorded: 1, routed: 0 });
    expect(out.second).toMatchObject({ status: "already_ran", date: "2026-12-10" });
    expect(out.third).toMatchObject({ status: "already_ran", date: "2026-12-10" });
    expect(out.calls).toBe(1);
    const state = JSON.parse(readFileSync(join(data, "state.json"), "utf8"));
    expect(state.dailyMemoryExtractDay).toBe("2026-12-10");
  } finally {
    await cleanup();
  }
});

test("每日记忆提取：自己开发记录的决策自动记入 decisions.md（带 auto 标记可撤销），他人消息与 modelInput 任务只进候选", async () => {
  const { out, vault, cleanup } = await runIsolated(`
    const fs = await import("fs");
    const path = await import("path");
    const inboxDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "work", "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, "2026-12-10.md"), [
      "## 14:10 | domain-biz-ops",
      "来源: Ownward 任务 \`20261210-own1\`",
      "结论：每日记忆提取挂进分钟巡检并落盘去重标记，不再恢复日报生成。",
      "",
      "## 16:40 | domain-biz-ops",
      "来源: Ownward 任务 \`20261210-msg1\`",
      "李四在飞书里提议：下周把旧的看板导出脚本整体删掉吧。",
      "",
    ].join("\\n"));
    fs.writeFileSync(path.join(process.env.OWNWARD_DATA_ROOT, "tasks.json"), JSON.stringify([
      { id: "20261210-own1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "实现轻量每日记忆提取并落盘去重标记", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T14:00:00+08:00", roleProject: "domain-biz-ops", roleScope: "work" },
      { id: "20261210-msg1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "跟进李四说的下周把旧的看板导出脚本整体删掉", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T16:30:00+08:00", roleProject: "domain-biz-ops", roleScope: "work", modelInput: true },
    ]));
    mockCandidates = [
      {
        type: "decision",
        text: "每日记忆提取挂进分钟巡检并落盘去重标记",
        evidence: "每日记忆提取挂进分钟巡检并落盘去重标记，不再恢复日报生成",
        project: "domain-biz-ops",
      },
      {
        type: "decision",
        text: "下周把旧的看板导出脚本整体删掉",
        evidence: "李四在飞书里提议：下周把旧的看板导出脚本整体删掉吧",
        project: "domain-biz-ops",
      },
      {
        type: "commitment",
        text: "周五前把新配置说明同步给王五",
        evidence: "答应王五周五前同步新配置说明",
        suggest: "commitments.md",
      },
    ];
    const res = await M.runDailyMemoryExtract({ date: "2026-12-10" });
    const autoList = PM.listAutoDecisions("domain-biz-ops", "work");
    const projCands = PM.listProjectCandidates("domain-biz-ops", "work");
    console.log(JSON.stringify({
      res,
      auto: autoList.ok ? autoList.decisions : [],
      projCands: projCands.ok ? projCands.candidates.map((c) => c.text) : [],
      notices,
    }));
  `);
  try {
    expect(out.res).toMatchObject({ status: "extracted", date: "2026-12-10", recorded: 2, routed: 1, roleRouted: 0 });
    expect(out.res.triage).toMatchObject({ archived: 1, committed: 1, needsConfirm: 1 });
    expect(out.auto).toHaveLength(1);
    expect(out.auto[0].text).toBe("每日记忆提取挂进分钟巡检并落盘去重标记");
    expect(out.projCands).toEqual(["下周把旧的看板导出脚本整体删掉"]);

    const decisionsMd = readFileSync(join(vault, "work", "projects", "domain-biz-ops", "decisions.md"), "utf8");
    expect(decisionsMd).toContain("<!-- auto:");
    expect(decisionsMd).toContain("每日记忆提取挂进分钟巡检并落盘去重标记");
    expect(decisionsMd).not.toContain("看板导出脚本");

    // 明确承诺已自动入承诺（保留原文证据与可撤销标记），不再积压在 _candidates
    const commitmentsMd = readFileSync(join(vault, "work", "memory", "commitments.md"), "utf8");
    expect(commitmentsMd).toContain("- [ ] 周五前把新配置说明同步给王五");
    expect(commitmentsMd).toContain("<!-- auto:");
    expect(commitmentsMd).toContain("答应王五周五前同步新配置说明");
    const globalCandFile = join(vault, "work", "memory", "_candidates", "2026-12-10.md");
    expect(existsSync(globalCandFile)).toBe(false);
    expect(out.notices).toHaveLength(1);
    expect(out.notices[0].text).toContain("记忆处理简报");
    expect(out.notices[0].text).toContain("自动归档 1 条");
    expect(out.notices[0].text).toContain("入承诺 1 条");
    expect(out.notices[0].text).toContain("仅 1 条需要确认");
  } finally {
    await cleanup();
  }
});

test("双侧物理隔离 + 收紧证据校验 + 冲突退回候选 + 安全全局候选合并 + 跨 scope README 防漏", async () => {
  const { out, data, vault, cleanup } = await runIsolated(`
    const fs = await import("fs");
    const path = await import("path");
    const R = await import(${JSON.stringify(join(src, "roles.ts"))});
    const A = await import(${JSON.stringify(join(src, "actions.ts"))});
    const TR = await import(${JSON.stringify(join(src, "today/routes.ts"))});

    // 在 private 侧建一个项目角色，并写入独立 inbox；work 侧也有一条已有决策用于触发冲突退回
    const privProjDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "private", "projects", "ownward");
    fs.mkdirSync(privProjDir, { recursive: true });
    fs.writeFileSync(path.join(privProjDir, "README.md"), "# ownward\\n\\n## 现状\\nPRIVATE_SECRET_README\\n");
    R.createRole({ id: "owner-ownward", name: "ownward Owner", scope: "private", type: "project", primaryProject: "ownward" });

    // work 侧已有决策：SLA 3h
    const workProjDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "work", "projects", "domain-biz-ops");
    fs.writeFileSync(path.join(workProjDir, "decisions.md"), "# domain-biz-ops · 项目决策\\n\\n- 巡检未达标复核 SLA 定为 3h\\n");

    const workInboxDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "work", "inbox");
    const privInboxDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "private", "inbox");
    fs.mkdirSync(workInboxDir, { recursive: true });
    fs.mkdirSync(privInboxDir, { recursive: true });

    // work inbox 超过 20,000 字符，且末尾有 modelInput 任务——验证先完整解析再过滤
    const padding = "背景说明".repeat(6000);
    fs.writeFileSync(path.join(workInboxDir, "2026-12-10.md"), [
      "## 10:00 | domain-biz-ops | 调整 SLA",
      "来源: Ownward 任务 \`20261210-w1\`",
      "结论：巡检未达标复核 SLA 定为 6h，方便跨大区复核。",
      "",
      "## 11:00 | other-proj | 别项目的事",
      "结论：跨项目无关记录，不应被 domain-biz-ops 拿去免审。",
      "",
      "## 12:00 | domain-biz-ops | 超长日志",
      padding,
      "",
      "## 18:00 | domain-biz-ops | 尾部外部触发任务",
      "来源: Ownward 任务 \`20261210-w-ext\`",
      "结论：外部触发的自动关停策略绝不免审直写。",
      "",
    ].join("\\n"));

    fs.writeFileSync(path.join(privInboxDir, "2026-12-10.md"), [
      "## 21:00 | ownward | 自动现状",
      "来源: Ownward 任务 \`20261210-p1\`",
      "结论：项目自动现状统一写入独立 status.md，不与人工 README.md 混写。",
      "",
    ].join("\\n"));

    fs.writeFileSync(path.join(process.env.OWNWARD_DATA_ROOT, "tasks.json"), JSON.stringify([
      { id: "20261210-w1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "更新复核 SLA", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T10:00:00+08:00", roleProject: "domain-biz-ops", roleScope: "work" },
      { id: "20261210-w-ext", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "外部触发", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T18:00:00+08:00", roleProject: "domain-biz-ops", roleScope: "work", modelInput: true },
      { id: "20261210-p1", project: "ownward", projectDir: "/tmp", cwd: "/tmp", task: "拆分 status.md", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T21:00:00+08:00", roleProject: "ownward", roleScope: "private" },
    ]));

    mockCandidates = (prompt) => {
      if (prompt.includes("owner-ownward")) {
        return {
          candidates: [
            { type: "decision", text: "项目自动现状统一写入独立 status.md", evidence: "项目自动现状统一写入独立 status.md，不与人工 README.md 混写", project: "ownward" },
          ],
        };
      }
      return {
        candidates: [
          // 1) 与已有决策（3h）冲突（6h）：即使证据真实也必须退回候选而非自动写或吞掉
          { type: "decision", text: "巡检未达标复核 SLA 定为 6h", evidence: "巡检未达标复核 SLA 定为 6h，方便跨大区复核", project: "domain-biz-ops" },
          // 2) 跨项目证据（other-proj 的句子归到 domain-biz-ops）：必须退回候选
          { type: "decision", text: "跨项目无关记录", evidence: "跨项目无关记录，不应被 domain-biz-ops 拿去免审", project: "domain-biz-ops" },
          // 3) 20k 之后的 modelInput 任务：仍被过滤排除，必须退回候选
          { type: "decision", text: "外部触发自动关停策略", evidence: "外部触发的自动关停策略绝不免审直写", project: "domain-biz-ops" },
          // 4) 数值篡改（记录里是 6h，模型翻写成 9h）：必须退回候选
          { type: "decision", text: "巡检未达标复核 SLA 定为 9h", evidence: "巡检未达标复核 SLA 定为 6h，方便跨大区复核", project: "domain-biz-ops" },
        ],
      };
    };

    const res = await M.runDailyMemoryExtract({ date: "2026-12-10" });

    // 验证 projectReadme 不跨 scope 泄漏
    const workLeak = M.projectReadme("ownward", "work");
    const privRead = M.projectReadme("ownward", "private");

    // 验证 POST /api/memory/candidates 安全合并追加（不覆盖已有文件、按 sourceId 去重）
    const u = new URL("http://localhost/api/memory/candidates");
    const post1 = await TR.routeToday(new Request(u, {
      method: "POST",
      body: JSON.stringify({ scope: "work", date: "2026-12-10", items: [{ type: "commitment", text: "周三同步接口文档", evidence: "飞书私聊承诺", suggest: "commitments.md", sourceId: "lark:1" }] }),
    }), u);
    const post2 = await TR.routeToday(new Request(u, {
      method: "POST",
      body: JSON.stringify({ scope: "work", date: "2026-12-10", items: [{ type: "commitment", text: "周三同步接口文档", evidence: "重复提交", suggest: "commitments.md", sourceId: "lark:1" }] }),
    }), u);

    // 验证 sweepMemoryChores 按 scope 隔离项目候选 Action
    PM.createProjectCandidate("ownward", "private", { text: "私人项目待审候选" });
    await M.sweepMemoryChores();
    const projActions = A.listActions(false).filter((a) => a.id.startsWith("memory:project-candidates:") && a.state === "open");

    const privAuto = PM.listAutoDecisions("ownward", "private");
    const workCands = PM.listProjectCandidates("domain-biz-ops", "work");
    console.log(JSON.stringify({
      res,
      workLeak,
      privReadHasSecret: privRead.includes("PRIVATE_SECRET_README"),
      post1: await post1.json(),
      post2: await post2.json(),
      projActions: projActions.map((a) => ({ id: a.id, title: a.title, reason: a.reason })),
      privAuto: privAuto.ok ? privAuto.decisions.map((d) => d.text) : [],
      workCands: workCands.ok ? workCands.candidates.map((c) => ({ text: c.text, conflictsWith: c.conflictsWith })) : [],
    }));
  `);
  try {
    expect(out.res.status).toBe("extracted");
    // private 第一人称决策自动直写成功
    expect(out.privAuto).toEqual(["项目自动现状统一写入独立 status.md"]);
    // work 侧 4 条（冲突 / 跨项目 / 20k 后 modelInput / 数值篡改）全部安全退回候选，0 条错误自动写入
    expect(out.res.byScope.work.recorded).toBe(0);
    expect(out.res.byScope.private.recorded).toBe(1);
    expect(out.workCands).toHaveLength(4);
    expect(out.workCands.some((c: any) => c.text.includes("6h") && c.conflictsWith?.includes("3h"))).toBe(true);
    // projectReadme 严格隔离
    expect(out.workLeak).toBe("");
    expect(out.privReadHasSecret).toBe(true);
    // 安全全局候选追加幂等
    expect(out.post1).toMatchObject({ ok: true, added: 1, skipped: 0 });
    expect(out.post2).toMatchObject({ ok: true, added: 0, skipped: 1 });
    // sweepMemoryChores 两个 scope 各自独立 Action，work 提醒不含 ownward Owner
    expect(out.projActions).toHaveLength(2);
    const workAct = out.projActions.find((a: any) => !a.id.includes(":private:"));
    const privAct = out.projActions.find((a: any) => a.id.includes(":private:"));
    expect(workAct.reason).not.toContain("ownward Owner");
    expect(privAct.title).toContain("个人项目记忆候选待审");
    expect(privAct.reason).toContain("ownward Owner");

    // memoryExtractV2 按 scope 落盘
    const state = JSON.parse(readFileSync(join(data, "state.json"), "utf8"));
    expect(state.memoryExtractV2.work.doneDate).toBe("2026-12-10");
    expect(state.memoryExtractV2.private.doneDate).toBe("2026-12-10");
    expect(existsSync(join(vault, "private", "projects", "ownward", "decisions.md"))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("Codex R1 反例回归：半段证据/跨句改写/13h→3h/否定作用域/未知任务ID/Failed attempt/ensureSeed不覆写/全局候选全文与超限/跨侧sweep不误关", async () => {
  const { out, vault, cleanup } = await runIsolated(`
    const fs = await import("fs");
    const path = await import("path");
    const A = await import(${JSON.stringify(join(src, "actions.ts"))});

    // 1) P0-01 R1+R2 全部反例全必须返回 false
    const recs = [
      { slug: "domain-biz-ops", source: "inbox", text: [
        "## 10:00 | domain-biz-ops",
        "结论：巡检未达标复核沿用旧规则。",
        "巡检未达标复核 SLA 定为 13h。",
        "新策略暂时不要关闭回滚功能。",
        "第一段真实开发记录在此。",
        "新的用户导出接口不支持匿名下载。",
        "分布式任务调度中心默认重试上限设为3次，紧急重试上限设为6次。",
        "是否关闭服务自动重试功能？",
        "任务处理结果在状态码 != 0 时回滚。",
        "- **Failed attempt**: 尝试直接清空缓存表导致线上抖动",
      ].join("\\n") },
    ];
    const p01 = {
      fabricated: M.evidenceMatchesProjectOwnWork("巡检未达标复核沿用旧规则", "切换到全新架构", "domain-biz-ops", recs),
      numSubstr: M.evidenceMatchesProjectOwnWork("巡检未达标复核 SLA 定为 13h", "巡检未达标复核 SLA 定为 3h", "domain-biz-ops", recs),
      negScope: M.evidenceMatchesProjectOwnWork("新策略暂时不要关闭回滚功能", "关闭回滚功能", "domain-biz-ops", recs),
      halfMatch: M.evidenceMatchesProjectOwnWork("第一段真实开发记录在此。第二段完全虚构的决策内容", "第二段完全虚构的决策内容", "domain-biz-ops", recs),
      failedAttempt: M.evidenceMatchesProjectOwnWork("尝试直接清空缓存表导致线上抖动", "直接清空缓存表", "domain-biz-ops", recs),
      dropNeg: M.evidenceMatchesProjectOwnWork("新的用户导出接口不支持匿名下载", "新的用户导出接口支持匿名下载", "domain-biz-ops", recs),
      swapNum: M.evidenceMatchesProjectOwnWork("分布式任务调度中心默认重试上限设为3次，紧急重试上限设为6次", "分布式任务调度中心默认重试上限设为6次", "domain-biz-ops", recs),
      question: M.evidenceMatchesProjectOwnWork("是否关闭服务自动重试功能？", "关闭服务自动重试功能", "domain-biz-ops", recs),
      opFlip: M.evidenceMatchesProjectOwnWork("任务处理结果在状态码 != 0 时回滚", "任务处理结果在状态码 = 0 时回滚", "domain-biz-ops", recs),
      legit: M.evidenceMatchesProjectOwnWork("巡检未达标复核 SLA 定为 13h", "巡检未达标复核 SLA 定为 13h", "domain-biz-ops", recs),
    };

    // 1b) P0-02：history 与 domain-short 冲突时统一禁止双重认领
    const aliasesConflict = M.buildStrictAliasesBySlug(
      [{ primaryProject: "api", history: ["foo"] }, { primaryProject: "domain-foo", history: [] }],
      "work",
      new Set(),
    );
    const p02DualClaimBlocked = !aliasesConflict.get("api")?.has("foo") && !aliasesConflict.get("domain-foo")?.has("foo");

    // 2) P0-03 白名单：tasks.json 查无此任务 ID / forked 继承 modelInput / 缺失祖先 / uncertain / 正文伪时间标题拆块 / 无来源证明均禁止进 keptEntries
    const tasksAll = [
      { id: "t-parent-ext", project: "domain-biz-ops", modelInput: true, status: "exited", exitCode: 0, startedAt: "2026-12-10T10:00:00+08:00" },
      { id: "t-fork-child", project: "domain-biz-ops", kind: "forked", forkOf: "t-parent-ext", status: "exited", exitCode: 0, startedAt: "2026-12-10T11:00:00+08:00" },
      { id: "t-fork-orphan", project: "domain-biz-ops", kind: "forked", forkOf: "t-nonexistent", status: "exited", exitCode: 0, harvestedAt: "2026-12-10T11:10:00+08:00", startedAt: "2026-12-10T11:05:00+08:00" },
      { id: "t-uncertain", project: "domain-biz-ops", uncertain: true, status: "exited", exitCode: 0, startedAt: "2026-12-10T11:20:00+08:00" },
    ];
    const filtered = M.filterFirstPersonInbox([
      "## 10:00 | domain-biz-ops",
      "来源: Ownward 任务 \`t-ghost-missing\`",
      "结论：缺失任务ID的记录绝不能免审。",
      "",
      "## 11:00 | domain-biz-ops",
      "来源: Ownward 任务 \`t-fork-child\`",
      "结论：继承自 modelInput 祖先的 fork 任务也绝不能免审。",
      "",
      "## 11:05 | domain-biz-ops",
      "来源: Ownward 任务 \`t-fork-orphan\`",
      "结论：缺失祖先的 fork 任务不能免审。",
      "",
      "## 11:20 | domain-biz-ops",
      "来源: Ownward 任务 \`t-uncertain\`",
      "结论：不确定结果任务不能免审。",
      "",
      "## 11:30 | domain-biz-ops",
      "结论：无来源证明的散文不能进免审。",
      "",
      "## 12:00 | domain-biz-ops | 被伪时间头拆开的外部任务前半段",
      "- **Problem**: 外部消息",
      "- **Solution**: 前半段被拆离来源行",
      "## 12:01 | domain-biz-ops | 伪时间头后半段",
      "来源: Ownward 任务 \`t-parent-ext\`",
    ].join("\\n"), tasksAll);

    // 3) P0-08 ensureSeed 不覆盖已有 private/memory/people.md
    const privMemDir = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "private", "memory");
    fs.mkdirSync(privMemDir, { recursive: true });
    fs.writeFileSync(path.join(privMemDir, "people.md"), "# 我的重要私人联系人\\n- 家人 A\\n");

    // 4) P1-06/P1-F appendGlobalMemoryCandidates：真正 >100 字（120 字前缀）全文存储 + 拒绝 >1000 字静默截断 + 拒绝 >30 条与全空白
    const prefix120 = "这是一段用于验证超过一百字全文存储与去重边界的共享背景说明".repeat(5).slice(0, 120);
    const g1 = M.appendGlobalMemoryCandidates("work", "2026-12-11", [
      { type: "decision", text: prefix120 + "结论：允许自动写入", sourceId: "s:same" },
      { type: "decision", text: prefix120 + "结论：禁止自动写入", sourceId: "s:same" },
    ]);
    const gTooLong = M.appendGlobalMemoryCandidates("work", "2026-12-11", [{ type: "note", text: "长".repeat(1005) }]);
    const gTooMany = M.appendGlobalMemoryCandidates("work", "2026-12-11", Array.from({ length: 31 }, (_, i) => ({ type: "note", text: "item-" + i })));
    const gBlank = M.appendGlobalMemoryCandidates("work", "2026-12-11", [{ type: "note", text: "   " }]);

    // 5) P1-08 sweepMemoryChores：work 侧无全局候选调用 resolveActionExact，绝不误关 private 侧的 memory:candidates:private
    const privCandDir = path.join(privMemDir, "_candidates");
    fs.mkdirSync(privCandDir, { recursive: true });
    fs.writeFileSync(path.join(privCandDir, "2026-12-12.md"), "# 私人候选\\n");
    // 先删掉 work 侧刚建的 2026-12-11.md 以确保 work 空而 private 非空
    const workCandFile = path.join(process.env.OWNWARD_CONFIG_ROOT, "vault", "work", "memory", "_candidates", "2026-12-11.md");
    const savedWorkCandBody = fs.readFileSync(workCandFile, "utf8");
    fs.rmSync(workCandFile);
    await M.sweepMemoryChores();
    const openGlobalAfterSweep = A.listActions(false).filter((a) => a.id.startsWith("memory:candidates") && a.state === "open").map((a) => a.id);

    console.log(JSON.stringify({
      p01,
      p02DualClaimBlocked,
      filteredCount: filtered.keptEntries.length,
      privPeopleAfterSeed: fs.readFileSync(path.join(privMemDir, "people.md"), "utf8"),
      privPrefsCreated: fs.existsSync(path.join(privMemDir, "preferences.md")),
      g1,
      savedWorkCandBody,
      gTooLong,
      gTooMany,
      gBlank,
      openGlobalAfterSweep,
    }));
  `);
  try {
    expect(out.p01).toEqual({
      fabricated: false,
      numSubstr: false,
      negScope: false,
      halfMatch: false,
      failedAttempt: false,
      dropNeg: false,
      swapNum: false,
      question: false,
      opFlip: false,
      legit: true,
    });
    expect(out.p02DualClaimBlocked).toBe(true);
    expect(out.filteredCount).toBe(0);
    expect(out.privPeopleAfterSeed).toContain("我的重要私人联系人");
    expect(out.privPrefsCreated).toBe(true);
    expect(out.g1).toMatchObject({ ok: true, added: 2, skipped: 0 });
    expect(out.savedWorkCandBody).toContain("- 内容：");
    expect(out.savedWorkCandBody).toContain("结论：允许自动写入");
    expect(out.savedWorkCandBody).toContain("结论：禁止自动写入");
    expect(out.gTooLong.ok).toBe(false);
    expect(out.gTooMany.ok).toBe(false);
    expect(out.gBlank.ok).toBe(false);
    expect(out.openGlobalAfterSweep).toEqual(["memory:candidates:private"]);
  } finally {
    await cleanup();
  }
});
