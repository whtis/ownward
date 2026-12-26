import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { parseGoals } from "../goals.ts";
import { isoWeek } from "../memory.ts";
import { fmt } from "../util.ts";
import { createProjectCandidate } from "../project-memory.ts";
import { createRole, createRoleCandidate, useVaultForTest } from "../roles.ts";
import { applyMemoryReview, isEmptyCandidateTemplate, listMemoryReview } from "./memory-review.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ownward-review-"));
  useVaultForTest(root, ["work", "private"]);
});
afterEach(() => {
  useVaultForTest(null);
  rmSync(root, { recursive: true, force: true });
});
const file = (name: string) => join(root, name);
const read = (name: string) => readFileSync(file(name), "utf8");
function seed(name: string, body: string) {
  mkdirSync(dirname(file(name)), { recursive: true });
  writeFileSync(file(name), body);
}
const work = "work/memory/_candidates/2026-12-22.md";
const personal = "private/memory/_candidates/2026-12-22.md";
const template = [
  "---", "date: 2026-12-22", "status: pending_review", "---", "",
  "# 2026-12-22 记忆候选（待确认）", "",
  "> 确认后把内容合并进对应正式文件，然后删掉本文件（或整段删掉不要的）。", "",
].join("\n");
const goal = "## [goal] 核对清单 <!-- src:test:1 -->\n- 证据：「第一行\n第二行」\n- 建议写入：weekly-goals.md\n";
const person = "## [person] 同事甲\n- 建议写入：people.md\n";
const accept = (id: string, target: string, text?: string) => applyMemoryReview({ op: "accept", items: [{ id, target, text }] });
const dismiss = (...ids: string[]) => applyMemoryReview({ op: "dismiss", items: ids.map(id => ({ id })) });

describe("今日记忆审核：全局候选", () => {
  test("查看零写入，建议纠正旧目标，采纳改写正文在历史之前，保留同日原文与跨 scope 候选", async () => {
    const body = (template + goal + "\n" + person).replace(/\n/g, "\r\n");
    seed(work, body);
    seed(personal, template.replace("status:", "scope: private\nstatus:") + goal);
    const history = "## 历史\n- [ ] 已归档\n";
    seed("work/memory/goals.md", "# 本周\n- [ ] 原有目标\n" + history);
    const { items, warnings } = listMemoryReview();
    expect(warnings).toEqual([]);
    expect(items.length).toBe(3);
    const [a, b, c] = items;
    expect(read(work)).toBe(body);
    expect(a.text).toBe("核对清单");
    expect(a.evidence).toBe("第一行\r\n第二行");
    expect(a.suggested).toBe("goals");
    expect(c.id).not.toBe(a.id);
    expect(a.source).toBe(work);
    expect(c.source).toBe(personal);
    expect(c.id).toBe(createHash("sha256").update(join(...personal.split("/"))).update("\0").update(goal.trimEnd()).digest("hex"));
    expect(a.targets.every(t => t.path.startsWith("work/memory/"))).toBe(true);
    expect(c.targets.every(t => t.path.startsWith("private/memory/"))).toBe(true);
    const result = await accept(a.id, "goals", "本周复核");
    expect(result.ok).toBe(true);
    expect(result.results[0].path).toBe("work/memory/goals.md");
    const saved = read("work/memory/goals.md");
    expect(saved).not.toContain("<!-- cand:");
    expect(parseGoals(saved).goals.map(g => g.text)).toEqual(["原有目标", "本周复核"]);
    expect(saved.endsWith(history)).toBe(true);
    expect(existsSync(file("work/memory/weekly-goals.md"))).toBe(false);
    expect(read(work)).toBe(body.replace(goal.replace(/\n/g, "\r\n"), ""));
    expect((await accept(a.id, "goals", "本周复核")).ok).toBe(false);
    expect(read("work/memory/goals.md")).toBe(saved);
    expect((await dismiss(b.id)).ok).toBe(true);
    expect(existsSync(file(work))).toBe(false);
    expect(listMemoryReview().items.map(i => i.id)).toEqual([c.id]);
  });

  test("同文件多条批量处理、推荐白名单、长正文、无分流模式", async () => {
    useVaultForTest(root, [""]);
    const path = work.slice(5);
    const long = "长".repeat(240);
    seed(path, template + "## [commitment] 长长…\n- 内容：" + long + "\n- 建议写入：../../evil.md\n\n"
      + "## [preference] 直说\n- 建议写入：?\n\n## [decision] 决策\n- 建议写入：people.md\n\n## [fact] 事实\n- 建议写入：people.md\n");
    const [a, b, c, d] = listMemoryReview().items;
    expect(a.text).toBe(long);
    expect(a.scope).toBe("");
    expect(a.suggested).toBe("commitments");
    expect(b.suggested).toBe("preferences");
    expect(c.suggested).toBeUndefined();
    expect(d.suggested).toBe("facts");
    const result = await applyMemoryReview({ op: "accept", items: [
      { id: a.id, target: a.suggested }, { id: b.id, target: b.suggested }, { id: c.id }, { id: d.id, target: d.suggested },
    ] });
    expect(result.ok).toBe(false);
    expect(result.results.map(r => r.ok)).toEqual([true, true, false, true]);
    expect(read("memory/commitments.md")).toContain("- [ ] " + long);
    expect(read("memory/preferences.md")).toContain("- 直说");
    expect(read("memory/facts.md")).toContain("- 事实");
    expect(listMemoryReview().items.map(i => i.id)).toEqual([c.id]);
    expect(existsSync(file("evil.md"))).toBe(false);
  });

  test("保留手工注释、无法判断边界的段落和围栏，只删除明确选中的一条", async () => {
    const unknown = "手工备注\n```md\n" + goal + "```\n## [note] 无结尾\n- 证据：「没有引号\n"
      + "## [preference] 手写标题\n- 内容：另外的正文\n- 建议写入：preferences.md\n";
    seed(work, template + unknown + person);
    const { items, warnings } = listMemoryReview();
    expect(items.length).toBe(1);
    expect(warnings.length).toBe(1);
    expect((await dismiss(items[0].id)).ok).toBe(true);
    expect(read(work)).toBe(template + unknown);
    expect(isEmptyCandidateTemplate(template + unknown)).toBe(false);
    expect(isEmptyCandidateTemplate(template + "# 其他\n")).toBe(false);
    expect(isEmptyCandidateTemplate(template.replace("status:", "owner: 人\nstatus:"))).toBe(false);
    expect(isEmptyCandidateTemplate(template)).toBe(true);
    expect(isEmptyCandidateTemplate("# 2026-12-22 记忆候选\n")).toBe(true);
    expect(isEmptyCandidateTemplate("")).toBe(true);
  });

  test("仅按本周实际待办判重，完成项可清理，历史与代码示例不能误判", async () => {
    const dest = "work/memory/goals.md";
    seed(work, template + goal);
    seed(dest, "# 目标\n```\n- [ ] 核对清单\n```\n## 历史\n- [ ] 核对清单\n");
    const [{ id }] = listMemoryReview().items;
    expect((await accept(id, "goals")).ok).toBe(true);
    expect(parseGoals(read(dest)).goals.map(g => g.text)).toEqual(["核对清单"]);
    seed(work, template + goal);
    const checked = "# 目标\n- [x] 核对清单\n";
    seed(dest, checked);
    const res = await accept(id, "goals");
    expect(res.ok).toBe(true);
    expect(res.results[0].duplicate).toBe(true);
    expect(read(dest)).toBe(checked);
    expect(existsSync(file(work))).toBe(false);
  });

  test("换周必须按当前版本确认，同批只换一次，旧周正文和完整历史均保留", async () => {
    const dest = "private/memory/goals.md";
    const to = isoWeek(new Date(fmt(new Date(), "date") + "T12:00:00"));
    const header = "---\ntype: weekly_goals\nweek: 2020-W52\ncustom: keep\n---\n\n# 本周目标（2020-W52）\n";
    const old = "\n- [x] 核对清单\n\n补充说明\n\n";
    const history = Array.from({ length: 12 }, (_, i) => `\n### 2020-W${51 - i}\n旧周 ${i}\n`).join("");
    seed(dest, header + old + "## 历史\n" + history);
    seed(personal, template + goal + person + goal.replace("核对清单", "第二条"));
    const [a, b, c] = listMemoryReview().items;
    const prior = a.targets.find(t => t.key === "goals").rollover;
    expect(prior.from).toBe("2020-W52");
    expect(prior.to).toBe(to);
    expect((await accept(a.id, "goals")).ok).toBe(false);
    expect(read(dest)).toBe(header + old + "## 历史\n" + history);
    const changed = read(dest) + "补记\n";
    seed(dest, changed);
    const submit = (rollover: string) => applyMemoryReview({ op: "accept", items: [
      { id: a.id, target: "goals", rollover }, { id: b.id, target: "goals", rollover, text: "核对清单" },
      { id: c.id, target: "goals", rollover },
    ] });
    expect((await submit(prior.version)).ok).toBe(false);
    expect(read(dest)).toBe(changed);
    const current = listMemoryReview().items[0].targets.find(t => t.key === "goals").rollover;
    const result = await submit(current.version);
    expect(result.ok).toBe(true);
    expect(result.results[1].duplicate).toBe(true);
    const saved = read(dest);
    expect(saved).toContain("week: " + to);
    expect(saved).toContain("custom: keep");
    expect(saved).toContain(`# 本周目标（${to}）`);
    expect(saved.endsWith("## 历史\n\n### 2020-W52\n" + old + history + "补记\n")).toBe(true);
    expect(parseGoals(saved).goals.map(g => g.text)).toEqual(["核对清单", "第二条"]);
    expect(existsSync(file(personal))).toBe(false);
  });

  test("拒绝在未来周、旧周异常模板或仍待确认的目标上写入", async () => {
    const dest = "work/memory/goals.md";
    const header = "---\ntype: weekly_goals\nweek: 2020-W52\n---\n# 本周目标（2020-W52）\n";
    seed(work, template + goal);
    for (const raw of [header.replaceAll("2020", "2099"), header.replace("本周目标", "旧标题"), header.replace("week: 2020-W52\n", ""),
      header + "> 新的一周，删掉这行即完成。\n", header + "## 历史\n## 历史\n"]) {
      seed(dest, raw);
      const [item] = listMemoryReview().items;
      expect(item.warning).toBeTruthy();
      expect((await accept(item.id, "goals")).ok).toBe(false);
      expect(read(dest)).toBe(raw);
      expect(read(work)).toBe(template + goal);
    }
  });

  test("原文过期、跨界目标、未知指令、重复请求、超长与保留标记不写入", async () => {
    seed(work, template + person);
    const [{ id }] = listMemoryReview().items;
    expect((await accept(id, "../../private/people")).ok).toBe(false);
    expect((await accept(id, "people", " ")).ok).toBe(false);
    expect((await accept(id, "people", "新".repeat(1001))).ok).toBe(false);
    expect((await accept(id, "people", "<!-- cand:abc -->越权")).ok).toBe(false);
    expect((await dismiss(id, id)).ok).toBe(false);
    expect((await applyMemoryReview({ op: "remove", items: [{ id }] })).ok).toBe(false);
    expect((await applyMemoryReview({ op: "dismiss", items: [{ id, target: "people" }] })).ok).toBe(false);
    expect(read(work)).toBe(template + person);
    seed(work, template + person.replace("甲", "乙"));
    expect((await dismiss(id)).ok).toBe(false);
    expect((await accept(id, "people")).ok).toBe(false);
    expect(read(work)).toContain("同事乙");
    expect(existsSync(file("work/memory/people.md"))).toBe(false);
  });

  test("正式文件损坏与跨 scope 软硬链接均保留候选，重复清理不再次写入", async () => {
    const dest = "work/memory/people.md";
    seed(work, template + person);
    seed(dest, "# 尚未闭合\n```\n");
    const [{ id }] = listMemoryReview().items;
    expect((await accept(id, "people")).ok).toBe(false);
    rmSync(file(dest));
    seed("private/secret.md", "不可触碰");
    for (const link of [symlinkSync, linkSync]) {
      link(file("private/secret.md"), file(dest));
      expect((await accept(id, "people")).ok).toBe(false);
      expect(read(work)).toBe(template + person);
      expect(read("private/secret.md")).toBe("不可触碰");
      rmSync(file(dest));
    }
    expect((await accept(id, "people")).ok).toBe(true);
    const saved = read(dest);
    seed(work, template + person); // 模拟正式内容已写入但候选清理失败
    seed(dest, "```\n" + saved + "```\n");
    expect((await accept(id, "people")).ok).toBe(false);
    expect(read(work)).toBe(template + person);
    seed(dest, saved);
    expect((await accept(id, "people", "不同正文")).ok).toBe(false);
    expect((await accept(id, "people")).ok).toBe(true);
    expect(read(dest)).toBe(saved);
    symlinkSync(file("private/secret.md"), file(work));
    expect(listMemoryReview().items).toHaveLength(0);
    expect(listMemoryReview().warnings).toHaveLength(1);
  });
});

describe("今日记忆审核：角色与项目", () => {
  beforeEach(() => {
    seed("work/projects/demo/README.md", "# Demo\n\n## 已知陷阱\n");
    expect(createRole({ id: "dev", name: "研发", scope: "work", type: "project", primaryProject: "demo", projects: ["demo"] }).ok).toBe(true);
  });

  test("与角色页共用人工晋升，拒绝改写、角色目标软链，清理失败重试不重复写入", async () => {
    expect(createRoleCandidate("dev", { text: "日志不含隐私", evidence: "原则" }).ok).toBe(true);
    const [a] = listMemoryReview().items;
    const raw = read(a.source);
    expect(a.kind).toBe("role");
    expect(a.owner).toBe("研发");
    expect((await accept(a.id, "goals")).ok).toBe(false);
    expect((await accept(a.id, "principles", "改写")).ok).toBe(false);
    const dest = "work/roles/dev/principles.md";
    rmSync(file(dest));
    seed("private/secret.md", "私密");
    symlinkSync(file("private/secret.md"), file(dest));
    expect((await accept(a.id, "principles")).ok).toBe(false);
    expect(read("private/secret.md")).toBe("私密");
    rmSync(file(dest));
    const applied = await accept(a.id, "principles");
    expect(applied.ok).toBe(true);
    expect(applied.results[0].path).toBe(dest);
    const saved = read(dest);
    expect(saved).toContain("日志不含隐私");
    seed(a.source, raw);
    seed(dest, "```\n" + saved + "```\n");
    expect((await accept(a.id, "principles")).ok).toBe(false);
    expect(read(a.source)).toBe(raw);
    seed(dest, saved);
    const retried = await accept(a.id, "principles");
    expect(retried.ok).toBe(true);
    expect(retried.results[0].duplicate).toBe(true);
    expect(read(dest)).toBe(saved);
    expect(listMemoryReview().items).toHaveLength(0);
  });

  test("项目批处理精确重复只清理，冲突留待核对，其他分类写入对应正式文件", async () => {
    const dest = "work/projects/demo/decisions.md";
    const original = "# 决策\n\n- 巡检未达标复核 SLA 定为 3h\n";
    seed(dest, original);
    for (const [kind, text] of [
      ["decision", "巡检未达标复核 SLA 定为 3h"], ["decision", "巡检未达标复核 SLA 定为 6h"],
      ["operations", "排障流程"], ["pitfall", "兼容问题"],
    ]) expect(createProjectCandidate("demo", "work", { text, kind }).ok).toBe(true);
    const { items } = listMemoryReview();
    expect(items).toHaveLength(4);
    expect(items.filter(i => !!i.warning)).toHaveLength(2);
    const result = await applyMemoryReview({ op: "accept", items: items.map(i => ({ id: i.id, target: i.suggested })) });
    expect(result.ok).toBe(false);
    expect(result.results.filter(r => r.ok)).toHaveLength(3);
    expect(result.results.filter(r => r.duplicate)).toHaveLength(1);
    expect(read(dest)).toBe(original);
    expect(read("work/projects/demo/operations.md")).toContain("排障流程");
    expect(read("work/projects/demo/README.md")).toContain("兼容问题");
    const left = listMemoryReview().items;
    expect(left).toHaveLength(1);
    expect(left[0].text).toContain("6h");
    expect((await dismiss(left[0].id)).ok).toBe(true);
    expect(read(dest)).toBe(original);
  });
});
