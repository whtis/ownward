// 项目知识候选层单测：跑在临时 vault 上（useVaultForTest 换根，两个模块共用 activeVault）。
// 锁死的还是那三条：scope 物理隔离、路径白名单（slug + candidateId 双白名单 + 前缀复核）、
// 人工晋升门（候选写完，README/decisions/operations 一个字都不能变）。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Scope } from "./paths.ts";
import {
  createProjectCandidate,
  dismissProjectCandidate,
  dismissProjectCandidates,
  isBackfilledCandidate,
  listProjectCandidates,
  promoteProjectCandidate,
} from "./project-memory.ts";
import { useVaultForTest, type Fail } from "./roles.ts";

const roots: string[] = [];

function freshVault(scopes: Scope[] = [""]): string {
  const root = mkdtempSync(join(tmpdir(), "ownward-projmem-test-"));
  roots.push(root);
  useVaultForTest(root, scopes);
  return root;
}

function seedProject(root: string, scope: Scope, slug: string, body = "# 项目\n现状") {
  const dir = join(scope ? join(root, scope) : root, "projects", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), body);
  return dir;
}

const ok = <T extends { ok: boolean }>(r: T): T => {
  expect((r as any).ok, `期望成功，实际：${(r as any).msg}`).toBe(true);
  return r;
};
const bad = (r: { ok: boolean }): Fail => {
  expect(r.ok).toBe(false);
  return r as Fail;
};
const newCand = (slug = "ownward", scope: Scope = "", text = "daemon 用 launchd 托管") =>
  (ok(createProjectCandidate(slug, scope, { text, sourceChatId: "chat-1", sourceRoleId: "ownward-dev" })) as any).candidate;

afterEach(() => useVaultForTest(null));
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe("创建候选", () => {
  test("落在 projects/<slug>/_candidates/，带来源与 pending 状态，正式文件纹丝不动", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "README_ORIGINAL");
    const c = newCand();

    const raw = readFileSync(join(dir, "_candidates", `${c.id}.md`), "utf8");
    expect(raw).toContain("project: ownward");
    expect(raw).toContain("source_chat: chat-1");
    expect(raw).toContain("source_role: ownward-dev");
    expect(raw).toContain("status: pending");
    expect(raw).toContain("daemon 用 launchd 托管");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("README_ORIGINAL");   // 人工晋升门
    expect(existsSync(join(dir, "decisions.md"))).toBe(false);
    expect(existsSync(join(dir, "operations.md"))).toBe(false);

    const list = ok(listProjectCandidates("ownward", "")) as any;
    expect(list.candidates).toHaveLength(1);
    expect(list.candidates[0]).toMatchObject({ id: c.id, project: "ownward", status: "pending", sourceRole: "ownward-dev" });
  });

  test("空内容 / 超长内容明确拒绝（超长不截断：截断=悄悄改写结论）", () => {
    const root = freshVault();
    seedProject(root, "", "ownward");
    expect(bad(createProjectCandidate("ownward", "", { text: "   " })).code).toBe("invalid");
    expect(bad(createProjectCandidate("ownward", "", { text: "长".repeat(1001) })).msg).toContain("1000");
    expect(readdirSync(join(root, "projects", "ownward"))).not.toContain("_candidates");
  });

  test("项目不存在是 not_found，不会凭空造一个项目目录出来", () => {
    const root = freshVault();
    expect(bad(createProjectCandidate("ghost", "", { text: "x" })).code).toBe("not_found");
    expect(bad(listProjectCandidates("ghost", "")).code).toBe("not_found");
    expect(existsSync(join(root, "projects", "ghost"))).toBe(false);
  });

  test("证据与改写：原文留证据，候选正文可以是人改写过的一句话", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const c = (ok(createProjectCandidate("ownward", "", {
      text: "端口写死 4517", evidence: "客户端 kickstart 里也是 4517",
    })) as any).candidate;
    const raw = readFileSync(join(dir, "_candidates", `${c.id}.md`), "utf8");
    expect(raw).toContain("证据：客户端 kickstart 里也是 4517");
    expect((ok(listProjectCandidates("ownward", "")) as any).candidates[0].evidence).toBe("客户端 kickstart 里也是 4517");
  });
});

describe("路径白名单", () => {
  test("slug 路径穿越拒绝：vault 里的别的文件一个字都碰不到", () => {
    const root = freshVault();
    seedProject(root, "", "ownward");
    writeFileSync(join(root, "outside.md"), "OUTSIDE");
    mkdirSync(join(root, "memory"), { recursive: true });
    writeFileSync(join(root, "memory", "people.md"), "PEOPLE");

    for (const slug of ["../memory", "../../etc", "a/b", "./ownward", "", "x".repeat(70)]) {
      expect(bad(createProjectCandidate(slug, "", { text: "x" })).code).not.toBe("conflict");
      expect(bad(listProjectCandidates(slug, "")).ok).toBe(false);
      expect(bad(promoteProjectCandidate(slug, "", "20260101-abcdef", "README")).ok).toBe(false);
      expect(bad(dismissProjectCandidate(slug, "", "20260101-abcdef")).ok).toBe(false);
    }
    expect(readFileSync(join(root, "outside.md"), "utf8")).toBe("OUTSIDE");
    expect(readFileSync(join(root, "memory", "people.md"), "utf8")).toBe("PEOPLE");
    // 大小写只是归一（项目 slug 恒小写，同 roles.ts），不是穿越
    const c = (ok(createProjectCandidate("OWNWARD", "", { text: "大写也是同一个项目" })) as any).candidate;
    expect(c.project).toBe("ownward");
    expect(existsSync(join(root, "projects", "ownward", "_candidates", `${c.id}.md`))).toBe(true);
  });

  test("候选 id 路径穿越拒绝（晋升与丢弃两条路都拦）", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "README_ORIGINAL");
    writeFileSync(join(root, "outside.md"), "OUTSIDE");
    newCand();
    for (const cid of ["../../outside", "../README", "a/b", "./x", "", "A".repeat(70), "/etc/passwd"]) {
      expect(bad(promoteProjectCandidate("ownward", "", cid, "README")).code).toBe("invalid");
      expect(bad(dismissProjectCandidate("ownward", "", cid)).code).toBe("invalid");
    }
    expect(readFileSync(join(root, "outside.md"), "utf8")).toBe("OUTSIDE");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("README_ORIGINAL");
    expect(readdirSync(join(dir, "_candidates"))).toHaveLength(1);   // 拒绝时候选还在
  });

  test("非法 scope 拒绝（不分流时给 work 也拒）", () => {
    const root = freshVault();
    seedProject(root, "", "ownward");
    expect(bad(createProjectCandidate("ownward", "work" as Scope, { text: "x" })).msg).toContain("scope");
    freshVault(["work", "private"]);
    expect(bad(createProjectCandidate("ownward", "../private" as Scope, { text: "x" })).msg).toContain("scope");
  });

  test("scope 物理隔离：private 项目的候选不落在 work 目录", () => {
    const root = freshVault(["work", "private"]);
    seedProject(root, "work", "shared");
    seedProject(root, "private", "shared");
    const c = newCand("shared", "private");
    expect(existsSync(join(root, "private", "projects", "shared", "_candidates", `${c.id}.md`))).toBe(true);
    expect(existsSync(join(root, "work", "projects", "shared", "_candidates"))).toBe(false);
    // 同名项目各算各的：work 那边列表是空的
    expect((ok(listProjectCandidates("shared", "work")) as any).candidates).toEqual([]);
  });
});

describe("人工晋升门", () => {
  test("晋升：写进目标文件并删候选；新目标白名单是 decisions/operations/pitfalls（兼容旧 README）", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "---\ntype: project_memory\nproject: ownward\nupdated_at: 2026-10-01\n---\n\n# ownward\n\n## 现状\n端口 4517\n\n## 已知陷阱\n- 旧陷阱\n");
    const c = (ok(createProjectCandidate("ownward", "", {
      text: "daemon 归 launchd 管，重启用 kickstart", evidence: "nohup 会被连坐杀掉", sourceChatId: "chat-9", sourceRoleId: "ownward-dev",
      kind: "operations", sourceType: "chat", sourceId: "chat-9:op1",
    })) as any).candidate;

    for (const t of ["role.json", "principles", "../../../etc/passwd", "README.md", "", "readme"]) {
      expect(bad(promoteProjectCandidate("ownward", "", c.id, t)).code).toBe("invalid");
    }
    expect(existsSync(join(dir, "_candidates", `${c.id}.md`))).toBe(true);   // 拒绝时候选还在

    const pr = ok(promoteProjectCandidate("ownward", "", c.id, "operations")) as any;
    expect(pr.target).toBe("operations");
    expect(pr.dest).toBe("ownward/operations.md");
    expect(JSON.stringify(pr)).not.toContain(root);   // 不回绝对路径：客户端不需要知道磁盘布局
    const md = readFileSync(join(dir, "operations.md"), "utf8");
    expect(md).toContain("# ownward · 部署与排障");
    expect(md).toContain("- daemon 归 launchd 管，重启用 kickstart");
    expect(md).toContain("来源：对话 chat-9 · 角色 ownward-dev");
    expect(md).toContain("证据：「nohup 会被连坐杀掉」");
    expect(existsSync(join(dir, "_candidates", `${c.id}.md`))).toBe(false);
    // README 是另一份文件，不该被顺手改
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("updated_at: 2026-10-01");
    // 晋升过的候选再晋升一次：明确 404，不是重复追加
    expect(bad(promoteProjectCandidate("ownward", "", c.id, "operations")).code).toBe("not_found");
  });

  test("晋升为 pitfalls 安全插入 README.md ## 已知陷阱（跳过代码围栏、保留 frontmatter、更新 updated_at、不掉进 ## 决策）", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", [
      "---",
      "type: project_memory",
      "project: ownward",
      "kind: domain",
      "updated_at: 2026-11-01",
      "---",
      "",
      "# ownward",
      "",
      "## 现状",
      "示例：",
      "```md",
      "## 已知陷阱",
      "- 这是代码块里的示例，不是真章节",
      "```",
      "",
      "## 已知陷阱",
      "- 别直接改主仓 master",
      "",
      "## 决策",
      "- 历史遗留决策",
      "",
    ].join("\n"));
    const c = newCand("ownward", "", "bun 不做类型检查，verify 必跑 tsc");
    const pr = ok(promoteProjectCandidate("ownward", "", c.id, "pitfalls")) as any;
    expect(pr.dest).toBe("ownward/README.md");
    expect(pr.section).toBe("已知陷阱");
    const md = readFileSync(join(dir, "README.md"), "utf8");
    expect(md).toContain("kind: domain");
    expect(md).not.toContain("updated_at: 2026-11-01");
    // 必须落在真实 ## 已知陷阱 下面、## 决策 之前，而不是代码块内或文件末尾
    const realPitIdx = md.lastIndexOf("## 已知陷阱");
    const decIdx = md.indexOf("## 决策");
    const newItemIdx = md.indexOf("bun 不做类型检查，verify 必跑 tsc");
    expect(newItemIdx).toBeGreaterThan(realPitIdx);
    expect(newItemIdx).toBeLessThan(decIdx);
  });

  test("README 存在重复 ## 已知陷阱 章节时显式拒绝（不瞎猜插入位置）；旧 README 目标过渡兼容写入 ## 现状并清占位行", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "# ownward\n\n## 现状\n(项目当前状态、入口、未决问题——人和 AI 共同维护，这是项目唯一真相)\n\n## 已知陷阱\n- a\n\n## 已知陷阱\n- b\n");
    const c1 = newCand("ownward", "", "重复章节不该静默写");
    const err = bad(promoteProjectCandidate("ownward", "", c1.id, "pitfalls"));
    expect(err.code).toBe("conflict");
    expect(err.msg).toContain("2 个");
    expect(existsSync(join(dir, "_candidates", `${c1.id}.md`))).toBe(true);

    const c2 = newCand("ownward", "", "过渡目标写入现状段");
    const r2 = ok(promoteProjectCandidate("ownward", "", c2.id, "README")) as any;
    expect(r2.deprecated).toBe(true);
    expect(r2.section).toBe("现状");
    const md = readFileSync(join(dir, "README.md"), "utf8");
    expect(md).not.toContain("人和 AI 共同维护");
    expect(md.indexOf("过渡目标写入现状段")).toBeLessThan(md.indexOf("## 已知陷阱"));
  });

  test("创建候选服务端统一精确判重（同正文幂等复用；同 sourceId 但正文不同绝不吞掉，而是拆条保留）", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const a = ok(createProjectCandidate("ownward", "", { text: "SLA 定为 3h", sourceId: "lark:msg-1", kind: "decision", sourceType: "collaboration", sourceDate: "2026-12-12" })) as any;
    expect(a.deduplicated).toBeUndefined();
    expect(a.candidate).toMatchObject({ kind: "decision", sourceType: "collaboration", sourceDate: "2026-12-12", sourceId: "lark:msg-1" });
    // 规范化精确全文一致 + 同 sourceId：幂等复用
    const bSame = ok(createProjectCandidate("ownward", "", { text: "「SLA 定为 3h。」", sourceId: "lark:msg-1" })) as any;
    expect(bSame.deduplicated).toBe(true);
    expect(bSame.candidate.id).toBe(a.candidate.id);
    // 同 sourceId 但正文不同（P0-04）：绝不吞掉新候选，独立入池且剥离冲突 sourceId
    const bDiff = ok(createProjectCandidate("ownward", "", { text: "SLA 定为 3h（补充）", sourceId: "lark:msg-1" })) as any;
    expect(bDiff.deduplicated).toBeUndefined();
    expect(bDiff.candidate.id).not.toBe(a.candidate.id);
    expect(bDiff.candidate.sourceId).toBeUndefined();
    // 不同数值（6h vs 3h）：绝不当重复
    const d = ok(createProjectCandidate("ownward", "", { text: "SLA 定为 6h" })) as any;
    expect(d.deduplicated).toBeUndefined();
    expect(readdirSync(join(dir, "_candidates"))).toHaveLength(3);
  });

  test("丢弃：删候选、不动正式文件；重复丢弃是 404", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "README_ORIGINAL");
    const c = newCand();
    ok(dismissProjectCandidate("ownward", "", c.id));
    expect(existsSync(join(dir, "_candidates", `${c.id}.md`))).toBe(false);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("README_ORIGINAL");
    expect(bad(dismissProjectCandidate("ownward", "", c.id)).code).toBe("not_found");
  });

  test("异常候选文件不炸列表（跳过并留痕），其余候选照常", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const c = newCand();
    writeFileSync(join(dir, "_candidates", "..evil.md"), "x");
    writeFileSync(join(dir, "_candidates", "notes.txt"), "x");
    const list = ok(listProjectCandidates("ownward", "")) as any;
    expect(list.candidates.map((x: any) => x.id)).toEqual([c.id]);
  });
});

describe("写正式文件的失败与越界", () => {
  test.skipIf(process.platform === "win32")("目标文件是只读时：明确失败、候选留着、正式文件一个字没变、不留 .tmp", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    writeFileSync(join(dir, "decisions.md"), "ORIGINAL");
    const c = newCand();

    chmodSync(dir, 0o500);   // 目录只读 → 临时文件建不出来（rename 也就不会发生）
    try {
      const f = bad(promoteProjectCandidate("ownward", "", c.id, "decisions"));
      expect(f.msg).toContain("失败");
      expect(f.msg).toContain("候选还在");
    } finally { chmodSync(dir, 0o700); }

    expect(readFileSync(join(dir, "decisions.md"), "utf8")).toBe("ORIGINAL");   // 没被截断成半份
    expect(existsSync(join(dir, "decisions.md.tmp"))).toBe(false);              // 也没留下临时文件
    expect(existsSync(join(dir, "_candidates", `${c.id}.md`))).toBe(true);      // 候选还在，可重试
    ok(promoteProjectCandidate("ownward", "", c.id, "decisions"));              // 重试就成功
    expect(readFileSync(join(dir, "decisions.md"), "utf8")).toContain("ORIGINAL");
  });

  test("晋升是原子替换：正式文件不会出现半份（临时文件 + rename）", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const c = newCand("ownward", "", "第一条");
    ok(promoteProjectCandidate("ownward", "", c.id, "operations"));
    // rename 之后 tmp 必须消失（留着会被 Obsidian/同步当成真文件）
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const c2 = newCand("ownward", "", "第二条");
    ok(promoteProjectCandidate("ownward", "", c2.id, "operations"));
    const md = readFileSync(join(dir, "operations.md"), "utf8");
    expect(md).toContain("第一条");     // 第二次晋升是追加，不是覆盖
    expect(md).toContain("第二条");
    expect(md.match(/# ownward · 部署与排障/g)).toHaveLength(1);   // 标题骨架只写一次
  });

  test("项目目录是指向 vault 外的软链：一律拒绝（字符串前缀拦不住这个）", () => {
    const root = freshVault();
    seedProject(root, "", "ownward");
    const outside = mkdtempSync(join(tmpdir(), "ownward-outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "README.md"), "OUTSIDE_README");
    symlinkSync(outside, join(root, "projects", "evil"), process.platform === "win32" ? "junction" : "dir");

    for (const r of [
      createProjectCandidate("evil", "", { text: "x" }),
      listProjectCandidates("evil", ""),
      promoteProjectCandidate("evil", "", "20260101-abcdef", "README"),
      dismissProjectCandidate("evil", "", "20260101-abcdef"),
    ]) expect(bad(r).msg).toContain("软链");

    expect(readFileSync(join(outside, "README.md"), "utf8")).toBe("OUTSIDE_README");
    expect(existsSync(join(outside, "_candidates"))).toBe(false);
    // vault 内的正常项目不受影响
    expect(ok(listProjectCandidates("ownward", "")) as any).toMatchObject({ ok: true });
  });

  test("vault 根自己是软链时照常工作（两边都取 realpath 再比）", () => {
    const real = mkdtempSync(join(tmpdir(), "ownward-realvault-"));
    roots.push(real);
    const link = join(mkdtempSync(join(tmpdir(), "ownward-linkvault-")), "vault");
    roots.push(link);
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    useVaultForTest(link, [""]);
    mkdirSync(join(real, "projects", "ownward"), { recursive: true });
    writeFileSync(join(real, "projects", "ownward", "README.md"), "# ownward");

    const c = (ok(createProjectCandidate("ownward", "", { text: "软链 vault 也要能写" })) as any).candidate;
    expect(existsSync(join(real, "projects", "ownward", "_candidates", `${c.id}.md`))).toBe(true);
    ok(promoteProjectCandidate("ownward", "", c.id, "README"));
    expect(readFileSync(join(real, "projects", "ownward", "README.md"), "utf8")).toContain("软链 vault 也要能写");
  });
});

describe("回填旧账：来源日期与批量丢弃", () => {
  test("日报分来的取日报日期，对话来的取入库日期；来源比入库早 7 天以上算回填", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const chat = newCand();
    const digest = ok(createProjectCandidate("ownward", "", { text: "旧决策", sourceChatId: "digest:2026-08-14" })) as any;
    expect(digest.candidate.sourceDate).toBe("2026-08-14");
    const list = (ok(listProjectCandidates("ownward", "")) as any).candidates;
    const byId = Object.fromEntries(list.map((c: any) => [c.id, c]));
    expect(byId[chat.id].sourceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(isBackfilledCandidate(byId[chat.id])).toBe(false);
    expect(isBackfilledCandidate({ sourceDate: "2026-08-14", createdAt: "2026-10-15T07:17:42.632Z" })).toBe(true);
    expect(isBackfilledCandidate({ sourceDate: "2026-10-14", createdAt: "2026-10-15T07:17:42.632Z" })).toBe(false);
    expect(isBackfilledCandidate({ sourceDate: "", createdAt: "2026-10-15T07:17:42.632Z" })).toBe(false);
    expect(readdirSync(join(dir, "_candidates"))).toHaveLength(2);
  });

  test("批量丢弃：全部校验过才动手；已不在的如实报；正式文件不碰", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "README_ORIGINAL");
    const a = newCand("ownward", "", "候选 A"), b = newCand("ownward", "", "候选 B"), c = newCand("ownward", "", "候选 C");
    expect(bad(dismissProjectCandidates("ownward", "", [a.id, "../../etc/passwd"])).code).toBe("invalid");
    expect(readdirSync(join(dir, "_candidates"))).toHaveLength(3);   // 坏一条整批不动
    expect(bad(dismissProjectCandidates("ownward", "", [])).code).toBe("invalid");
    expect(bad(dismissProjectCandidates("ownward", "", "x" as any)).code).toBe("invalid");
    ok(dismissProjectCandidate("ownward", "", b.id));
    const r = ok(dismissProjectCandidates("ownward", "", [a.id, b.id])) as any;
    expect(r.dismissed).toBe(1);
    expect(r.missing).toEqual([b.id]);
    expect(r.msg).toContain("另 1 条已不在");
    expect(readdirSync(join(dir, "_candidates")).map((f) => f.slice(0, -3))).toEqual([c.id]);
    expect(bad(dismissProjectCandidates("ownward", "", [a.id])).code).toBe("not_found");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("README_ORIGINAL");
  });
});

const okAny = (r: { ok: boolean }): any => ok(r);   // Result 是联合类型，测试里取成功分支的字段

describe("自动记入决策（自己开发记录里来的，2026-10-25）", () => {
  test("直接写进 decisions.md、带撤销标记；完全一致跳过，相似但改口径/数值/开关返冲突而非吞掉；撤销只删那一条", async () => {
    const { appendProjectDecision, listAutoDecisions, undoAutoDecision } = await import("./project-memory.ts");
    const root = freshVault();
    const dir = seedProject(root, "", "acme");
    writeFileSync(join(dir, "decisions.md"), "# acme · 项目决策\n\n- 手写的老决策：白名单开关存 DB\n  - 来源：人工\n");
    const a = okAny(appendProjectDecision("acme", "", { text: "复核 SLA 定为 3h，默认开启 auto-PR", evidence: "SLA 定为 3h", sourceDate: "2026-10-23" }));
    expect(a.appended).toBe(true);
    // 完全一致（仅差标点）：幂等跳过（duplicate）
    const exactDup = okAny(appendProjectDecision("acme", "", { text: "「复核 SLA 定为 3h，默认开启 auto-PR。」", sourceDate: "2026-10-24" }));
    expect(exactDup.appended).toBe(false);
    expect(exactDup.duplicate).toBeTruthy();
    expect(exactDup.conflict).toBeUndefined();
    // 数值或开关反转（3h → 6h / 开启 → 关闭）：高相似但绝不当重复，必须标 conflict 让上层退回候选
    const numFlip = okAny(appendProjectDecision("acme", "", { text: "复核 SLA 定为 6h，默认开启 auto-PR", sourceDate: "2026-10-24" }));
    expect(numFlip.appended).toBe(false);
    expect(numFlip.conflict).toContain("3h");
    expect(numFlip.conflictReason).toContain("数值");
    const toggleFlip = okAny(appendProjectDecision("acme", "", { text: "复核 SLA 定为 3h，默认关闭 auto-PR", sourceDate: "2026-10-24" }));
    expect(toggleFlip.appended).toBe(false);
    expect(toggleFlip.conflict).toContain("开启");
    expect(toggleFlip.conflictReason).toContain("开关");

    const c = okAny(appendProjectDecision("acme", "", { text: "LLM 费用核算用调用流水账本当真相源", sourceDate: "2026-10-24" }));
    const listed = okAny(listAutoDecisions("acme", "")).decisions;
    expect(listed.map((d) => d.id)).toEqual([c.id, a.id]);
    expect(listed[1].source).toContain("日报 2026-10-23");
    okAny(undoAutoDecision("acme", "", a.id!));
    const body = readFileSync(join(dir, "decisions.md"), "utf8");
    expect(body).not.toContain("复核 SLA 定为 3h");
    expect(body).toContain("手写的老决策");
    expect(body).toContain("调用流水账本");
    expect(bad(undoAutoDecision("acme", "", a.id!)).code).toBe("not_found");
    expect(bad(undoAutoDecision("acme", "", "../x")).code).toBe("invalid");
  });

  test("批量记入：完全一致的重复项清掉；相似冲突（3h→6h / 开启→关闭）严禁删候选，原样保留并上报 conflicted", async () => {
    const { acceptProjectCandidates, countProjectCandidates } = await import("./project-memory.ts");
    const root = freshVault();
    const dir = seedProject(root, "", "acme");
    writeFileSync(join(dir, "decisions.md"), "# acme · 项目决策\n\n- 巡检未达标复核 SLA 定为 3h\n- 自动修复默认开启 auto-PR 流程\n");
    const x = okAny(createProjectCandidate("acme", "", { text: "需求文档 Prompt 采用信息守恒优先", sourceChatId: "digest:2026-10-24" })).candidate;
    const exactDup = okAny(createProjectCandidate("acme", "", { text: "巡检未达标复核 SLA 定为 3h。", sourceChatId: "digest:2026-10-23" })).candidate;
    const conflictNum = okAny(createProjectCandidate("acme", "", { text: "巡检未达标复核 SLA 定为 6h", sourceChatId: "digest:2026-10-25" })).candidate;
    const conflictToggle = okAny(createProjectCandidate("acme", "", { text: "自动修复默认关闭 auto-PR 流程", sourceChatId: "digest:2026-10-25" })).candidate;
    expect(countProjectCandidates("acme", "")).toBe(4);
    // listProjectCandidates 高亮冲突原因
    const listed = okAny(listProjectCandidates("acme", "")).candidates;
    const byId = Object.fromEntries(listed.map((it: any) => [it.id, it]));
    expect(byId[conflictNum.id].conflictsWith).toContain("3h");
    expect(byId[conflictToggle.id].conflictsWith).toContain("开启");

    const r = okAny(acceptProjectCandidates("acme", "", [x.id, exactDup.id, conflictNum.id, conflictToggle.id]));
    expect(r.accepted).toBe(1);
    expect(r.duplicates).toBe(1);
    expect(r.conflicted).toHaveLength(2);
    expect(r.conflicted.map((k: any) => k.id).sort()).toEqual([conflictNum.id, conflictToggle.id].sort());
    // 关键红线：两条冲突候选绝不能被删掉！
    expect(countProjectCandidates("acme", "")).toBe(2);
    const body = readFileSync(join(dir, "decisions.md"), "utf8");
    expect(body).toContain("信息守恒优先");
    expect(body).toContain("来源：日报 2026-10-24");
    expect(body).not.toContain("6h");
    expect(bad(acceptProjectCandidates("acme", "", ["../evil"])).code).toBe("invalid");
  });

  test.skipIf(process.platform === "win32")("部分失败（写入成功但删候选失败）：显式报冲突而非假成功，重试因 candId 幂等标记不重复写", () => {
    const root = freshVault();
    const dir = seedProject(root, "", "ownward");
    const c = newCand("ownward", "", "唯一幂等决策内容");
    const candDir = join(dir, "_candidates");
    chmodSync(candDir, 0o500); // 允许读候选、允许写 decisions.md，但禁止 unlink 候选文件
    try {
      const partial = bad(promoteProjectCandidate("ownward", "", c.id, "decisions")) as any;
      expect(partial.code).toBe("conflict");
      expect(partial.partial).toBe(true);
      expect(partial.msg).toContain("防重标记");
    } finally {
      chmodSync(candDir, 0o700);
    }
    expect(readFileSync(join(dir, "decisions.md"), "utf8").match(/唯一幂等决策内容/g)).toHaveLength(1);
    // 恢复权限后重试晋升：成功删除候选，且不会再追加第二份！
    ok(promoteProjectCandidate("ownward", "", c.id, "decisions"));
    expect(existsSync(join(candDir, `${c.id}.md`))).toBe(false);
    expect(readFileSync(join(dir, "decisions.md"), "utf8").match(/唯一幂等决策内容/g)).toHaveLength(1);
  });

  test("Codex R1+R2 反例回归：运算符/标识符/小数/负号不误判 exact、比较符与短句冲突捕获、全列表语法、跨章 candId 不误判、未闭合围栏拒绝、无来源日期拒绝撤销", async () => {
    const { matchAgainstDecisions, parseDecisionEntries, appendProjectDecision, acceptProjectCandidates, undoAutoDecision } = await import("./project-memory.ts");
    // P0-04：!= vs =、api_v2 vs apiv2、小数点与负号绝不判 exact
    expect(matchAgainstDecisions([{ text: "条件 status != 0" }], "条件 status = 0")?.kind).toBe("conflict");
    expect(matchAgainstDecisions([{ text: "使用 api_v2" }], "使用 apiv2")?.kind).not.toBe("exact");
    expect(matchAgainstDecisions([{ text: "等待 1.5h" }], "等待 15h")?.kind).not.toBe("exact");
    expect(matchAgainstDecisions([{ text: "偏移量设为 -3" }], "偏移量设为 3")?.kind).not.toBe("exact");
    expect(matchAgainstDecisions([{ text: "开启", sourceId: "s1" }], "关闭", "s1")?.kind).toBe("conflict");

    // P0-05：短句反转与比较符反转（延迟<3秒 vs 延迟>3秒）全部命中 conflict
    expect(matchAgainstDecisions([{ text: "SLA 3h" }], "SLA 6h")?.kind).toBe("conflict");
    expect(matchAgainstDecisions([{ text: "缓存开启" }], "缓存关闭")?.kind).toBe("conflict");
    expect(matchAgainstDecisions([{ text: "等待3天" }], "等待6天")?.kind).toBe("conflict");
    expect(matchAgainstDecisions([{ text: "延迟<3秒" }], "延迟>3秒")?.kind).toBe("conflict");

    // P0-05：Markdown 解析跳过代码块围栏、支持缩进 - / * / + / 1. / 1)
    const parsed = parseDecisionEntries("---\ntype: d\n---\n```md\n- 代码示例不应算决策\n```\n  - 缩进短横决策\n* 星号决策\n+ 加号决策\n1. 点号编号决策\n2) 括号编号决策\n");
    expect(parsed.map((x) => x.text)).toEqual(["缩进短横决策", "星号决策", "加号决策", "点号编号决策", "括号编号决策"]);

    // P1-02 / P1-B & P1-03：围栏内伪 candId 与跨章节 candId 绝不触发幂等跳过；未闭合代码围栏拒绝写入；不改非目标区空行
    const root = freshVault();
    const dir = seedProject(root, "", "ownward", "# ownward\n\n## 定位\n保留三空行\n\n\n\n## 已知陷阱\n- 已有陷阱\n");
    const c = newCand("ownward", "", "真实需要写入的陷阱");
    writeFileSync(join(dir, "README.md"), `# ownward\n\n## 定位\n保留三空行\n\n\n\`\`\`md\n- 假装幂等 <!-- cand:${c.id} -->\n\`\`\`\n\n## 已知陷阱\n- 已有陷阱\n`);
    ok(promoteProjectCandidate("ownward", "", c.id, "pitfalls"));
    const afterReadme = readFileSync(join(dir, "README.md"), "utf8");
    expect(afterReadme).toContain("真实需要写入的陷阱");
    expect(afterReadme).toContain("保留三空行\n\n\n```md"); // 非目标区空行原样保留

    // P1-B：## 现状 含同 candId 时，晋升到尚不存在的 ## 已知陷阱 绝不跨章误判为 alreadyPresent
    const crossDir = seedProject(root, "", "crosssec", "# crosssec\n\n## 现状\n- 已有正文\n");
    const cCross = newCand("crosssec", "", "跨章幂等测试条目");
    writeFileSync(join(crossDir, "README.md"), `# crosssec\n\n## 现状\n- 跨章幂等测试条目 <!-- cand:${cCross.id} -->\n`);
    ok(promoteProjectCandidate("crosssec", "", cCross.id, "pitfalls"));
    const crossMd = readFileSync(join(crossDir, "README.md"), "utf8");
    expect(crossMd).toContain("## 已知陷阱");
    expect(crossMd.slice(crossMd.indexOf("## 已知陷阱"))).toContain("跨章幂等测试条目");

    // P1-C：未闭合围栏的 README.md 与 decisions.md 均拒绝写入且保留候选
    const badDir = seedProject(root, "", "broken", "# broken\n\n```md\n未闭合围栏\n");
    writeFileSync(join(badDir, "decisions.md"), "# broken · 项目决策\n\n```md\n未闭合围栏\n");
    const cBroken = newCand("broken", "", "不应写进围栏内");
    expect(bad(promoteProjectCandidate("broken", "", cBroken.id, "pitfalls")).code).toBe("conflict");
    expect(bad(acceptProjectCandidates("broken", "", [cBroken.id])).code).toBe("conflict");
    expect(existsSync(join(badDir, "_candidates", `${cBroken.id}.md`))).toBe(true);

    // P2-04：撤销仅删除生成器自有行、保留用户手写续行，且缺少来源日期的手写 <!-- auto:ab --> 拒绝撤销
    const a = okAny(appendProjectDecision("ownward", "", { text: "自动决策条目测试", evidence: "证据原文", sourceDate: "2026-12-15" }));
    const decPath = join(dir, "decisions.md");
    writeFileSync(decPath, readFileSync(decPath, "utf8") + "  - 人工补充说明：不要误删我\n\n- 手写示例 <!-- auto:ab -->\n");
    expect(bad(undoAutoDecision("ownward", "", "ab")).code).toBe("conflict");
    okAny(undoAutoDecision("ownward", "", a.id!));
    const afterUndo = readFileSync(decPath, "utf8");
    expect(afterUndo).not.toContain("自动决策条目测试");
    expect(afterUndo).toContain("人工补充说明：不要误删我");
    expect(afterUndo).toContain("手写示例");
  });
});
