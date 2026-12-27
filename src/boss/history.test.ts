import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBossHistory } from "./history.ts";

const day = "2025-08-09";
const at = Date.parse(day + "T00:05:00+08:00");
const id = "sample_job_0123";
const url = "https://www.zhipin.com/job_detail/" + id + ".html";
const card = `{ t: '测试主管', u: '${url.slice(12)}', p: '20-25K', c: '示例企业', l: '示例市·东区' }`;
const action = "await apply('测试主管','示例企业')";
const ack = "45 heading 已向BOSS发送消息\n46 text 您好 如需修改打招呼内容，前往设置\n47 link 继续沟通";
const draft = "21 text 张先生 示例企业 HR\n22 text 测试主管 20-25K 示例市\n23 text entry area (settable) 自荐文字\n24 button 发送";
const sent = "25 text 送达\n26 text 自荐文字\n27 text entry area (settable)";
const index = `| [示例企业 · 测试主管](${url}) | 20-25K | 交付管理 |`;
const tmp: string[] = [];
afterEach(() => {
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "boss-observed-"));
  tmp.push(root);
  const dir = join(root, "2025/08/08"); // 前一日打开会话
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  function record(payload: unknown, ms: number) {
    lines.push(JSON.stringify({ type: "response_item", timestamp: new Date(ms).toISOString(), payload }));
  }
  function browser(text: string, code = "", ms = at, namespace = "mcp__cua_repl") {
    const call_id = "call" + lines.length;
    record({ type: "function_call", namespace, name: "js", call_id, arguments: JSON.stringify({ code }) }, ms);
    record({ type: "function_call_output", call_id, output: [{ type: "input_text", text }] }, ms);
  }
  function read(report = index) {
    record({ type: "message", phase: "final_answer", role: "assistant", content: [{ type: "output_text", text: "### 示例市\n已确认发送\n" + report }] }, at + 120_000);
    writeFileSync(join(dir, "rollout-example.jsonl"), lines.join("\n") + "\n{broken");
    return readBossHistory(day, [["codex", root]]);
  }
  return { root, dir, browser, read };
}

test("旁观按上海自然日核实回执和正文，跨午夜、重复目录、脏尾行不造成重复", async () => {
  const { root, browser, read } = fixture();
  browser(card);
  browser("22 link 立即沟通", action);
  browser(ack, "", at + 5000);
  browser(draft, "", at + 10_000);
  browser(sent, "", at + 20_000);
  const rows = await read();
  expect(rows).toEqual([{ id, title: "测试主管", company: "示例企业", salary: "20-25K", city: "示例市",
    url, status: "greeted", at: at + 5000, texts: ["您好", "自荐文字"], textAts: [at + 5000, at + 20_000] }]);
  expect(await readBossHistory(day, [["codex", root], ["other", root]])).toEqual(rows);
  expect(await readBossHistory("2025-08-08", [["codex", root]])).toEqual([]);
});

test("不凭终答、点击、外部工具模拟、缺失或过时的浏览器证据导入", async () => {
  for (const mode of ["report", "click", "other", "stale", "wrong", "many"]) {
    const { browser, read } = fixture();
    browser(card);
    if (mode === "click") browser("1 link 立即沟通", action);
    if (mode === "other") browser(ack, action, at, "shell");
    if (mode === "stale") browser(ack, action, at + 121_000);
    if (mode === "wrong") browser(ack, action.replace("示例企业", "另一企业"));
    if (mode === "many") browser(ack, action + ";" + action);
    expect(await read()).toEqual([]);
  }
});

test("同名岗位一条回执对应多条链接时不猜，查询串不进入结果", async () => {
  const { browser, read } = fixture();
  browser(card);
  browser(card.replace(id, "sample_job_0456"));
  browser(ack, action);
  expect(await read(index + "\n" + index.replace(id, "sample_job_0456"))).toEqual([]);
  const other = fixture();
  other.browser("85 link 测试主管, Value: " + url + "?tracking=hidden");
  other.browser(ack, action);
  const rows = await other.read();
  expect(rows[0]?.url).toBe(url);
  expect(JSON.stringify(rows)).not.toContain("hidden");
});

test("推荐文字不能替代链接标题，终答只列一个 ID 也不能消除同名歧义", async () => {
  const link = "85 link 测试主管, Value: " + url.slice(12);
  const second = link.replace("85 link", "87 link").replace(id, "sample_job_0456");
  for (const data of [
    link.replace("测试主管", "销售主管") + "\n87 text 职位推荐：测试主管",
    link.replace("测试主管", "高级测试主管"),
    link + "\n" + second,
    card + "\n" + second,
    card + "\n" + card.replace(id, "sample_job_0456"),
  ]) {
    const { browser, read } = fixture();
    browser(data);
    browser(ack, action);
    expect(await read()).toEqual([]);
  }
});

test("同名职位只有紧邻列表同一 AX 编号、标题和公司可确认时才导入", async () => {
  const link = "85 link 测试主管, Value: " + url.slice(12);
  const second = link.replace("85 link", "87 link").replace(id, "sample_job_0456");
  for (const stale of [false, true]) {
    const { browser, read } = fixture();
    browser("85 测试主管 20-25K 示例企业 示例市\n87 测试主管 20-25K 其他企业 示例市", "", at - (stale ? 30_000 : 5000));
    browser(link + "\n" + second);
    browser(ack, action);
    expect((await read()).map(r => r.id)).toEqual(stale ? [] : [id]);
  }
});

test("支持详情标题、结构化元组和浏览器文档标题，地址和标题必须在对应字段中", async () => {
  const path = url.slice(12);
  for (const text of [
    path + " text 测试主管 20-25K",
    "['测试主管', '" + path + "', '其他字段']",
    "['" + path + "', '22 heading 测试主管, Value: 1']",
    "31 HTML content 「测试主管招聘」_示例企业招聘-BOSS直聘, URL: " + path,
  ]) {
    const { browser, read } = fixture();
    browser(text);
    browser(ack, action);
    expect((await read()).map(r => r.id)).toEqual([id]);
  }
});

test("只有编辑框、送达正文不相符或无法读取正文时，不把草稿冒充发送", async () => {
  const { browser, read } = fixture();
  browser(card);
  browser("41 heading 已向BOSS发送消息\n43 link 继续沟通", action);
  browser(draft);
  browser(sent.replace("自荐文字", "不同正文"));
  const rows = await read();
  expect(rows[0]?.texts).toEqual([]);
});

test("失败必须能唯一定位卡片，工作经历不匹配不是已发送", async () => {
  const { browser, read } = fixture();
  browser(card);
  browser("33 heading 工作经历不匹配", action);
  const rows = await read("");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id, status: "failed", texts: [], reason: "工作经历不匹配" });
});

test("不跟随指向其他文件的符号链接，不允许用日期穿越目录", async () => {
  const { root, browser, read } = fixture();
  browser(card);
  browser(ack, action);
  expect(await read()).toHaveLength(1);
  const other = fixture();
  symlinkSync(join(root, "2025/08/08/rollout-example.jsonl"), join(other.dir, "rollout-alias.jsonl"));
  expect(await other.read()).toEqual([]);
  for (const date of ["../2025-08-09", "2025-02-30", "no"]) {
    await expect(readBossHistory(date, [["codex", root]])).rejects.toThrow(/日期/);
  }
});
