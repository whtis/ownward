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
      { id: "20261210-own1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "实现轻量每日记忆提取并落盘去重标记", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T14:00:00+08:00" },
      { id: "20261210-msg1", project: "domain-biz-ops", projectDir: "/tmp", cwd: "/tmp", task: "跟进李四说的下周把旧的看板导出脚本整体删掉", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: "2026-12-10T16:30:00+08:00", modelInput: true },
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
    expect(out.res).toMatchObject({ status: "extracted", date: "2026-12-10", recorded: 1, routed: 1, roleRouted: 0 });
    expect(out.auto).toHaveLength(1);
    expect(out.auto[0].text).toBe("每日记忆提取挂进分钟巡检并落盘去重标记");
    expect(out.projCands).toEqual(["下周把旧的看板导出脚本整体删掉"]);

    const decisionsMd = readFileSync(join(vault, "work", "projects", "domain-biz-ops", "decisions.md"), "utf8");
    expect(decisionsMd).toContain("<!-- auto:");
    expect(decisionsMd).toContain("每日记忆提取挂进分钟巡检并落盘去重标记");
    expect(decisionsMd).not.toContain("看板导出脚本");

    const globalCandFile = join(vault, "work", "memory", "_candidates", "2026-12-10.md");
    expect(existsSync(globalCandFile)).toBe(true);
    expect(readFileSync(globalCandFile, "utf8")).toContain("周五前把新配置说明同步给王五");
    expect(out.notices).toHaveLength(1);
    expect(out.notices[0].text).toContain("今日记忆候选已生成");
    expect(out.notices[0].text).toContain("另有 1 条自己的决策已自动记入");
  } finally {
    await cleanup();
  }
});
