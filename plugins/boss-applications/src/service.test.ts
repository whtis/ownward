import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BossService } from "./service.ts";
import { LocalStore } from "./ledger.ts";
import { matches, settings } from "./policy.ts";
import { BossBlock, type BossBrowser, type Job, type Observation, type PastContact, type Settings } from "./types.ts";

const at = (d: number, h: number) => Date.parse(`2026-10-${d}T${String(h).padStart(2, "0")}:00:00+08:00`);
const job = (id: string): Job => ({
  id, title: "测试经理", city: "测试市", salary: "55-70K·13薪", company: "示例企业",
  url: "https://www.zhipin.com/job_detail/" + id + ".html",
});
const initial = job("initial"), one = job("fresh_1"), two = job("fresh_2");
const rule = { url: "https://www.zhipin.com/web/geek/jobs?query=QA&city=101010100", city: "测试市",
  include: ["经理"], exclude: ["外包"], aboveK: 50 };
const config: Settings = { rules: [rule], limit: 1, applyAt: "09:00", trackAt: "14:00", greeting: "", resume: "example.pdf" };
const fresh: Observation = { contact: "new", resume: "unknown" };
const greeted: Observation = { contact: "contacted", greeting: "你好", resume: "locked" };
const ready: Observation = { contact: "contacted", resume: "ready", read: true, replied: true };
const sent: Observation = { ...ready, resume: "sent", version: config.resume };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(active?: () => boolean) {
  const root = mkdtempSync(join(tmpdir(), "boss-daily-"));
  dirs.push(root);
  const store = new LocalStore(join(root, "private"));
  const state = {
    now: at(10, 8), jobs: [initial], account: "local", calls: [] as string[], inspected: [] as string[],
    requests: 0, warnings: 0, past: [] as PastContact[], checks: new Map<string, Observation>(),
  };
  const browser: BossBrowser = {
    async account() { return state.account; },
    async login() {},
    async search() { state.requests++; return { account: state.account, jobs: state.jobs }; },
    async inspect(j) { state.inspected.push(j.id); return state.checks.get(j.id) ?? fresh; },
    async send(j, account, action, content, guard) {
      guard();
      expect(account).toBe("local");
      expect(store.read()?.entries.find(row => row.id === j.id)?.uncertain).toBe(action);
      expect(content).toBe(action === "greet" ? "" : "example.pdf");
      state.calls.push(j.id + ":" + action);
      const obs = action === "greet" ? greeted : sent;
      state.checks.set(j.id, obs);
      return obs;
    },
    close() {},
  };
  const build = () => new BossService({ store, browser, active, now: () => state.now, alert() { state.warnings++; }, history: async () => state.past });
  let service = build();
  const cmd = (action: string, body = {}, session = "ui") => service.command({ action, ...body }, session);
  const enable = async (settings = config) => {
    const token = (await cmd("preview", { settings })).preview!.token;
    return cmd("enable", { token, settings, confirmed: true });
  };
  const tick = async (day: number, h: number) => { state.now = at(day, h); await service.tick(); return cmd("state"); };
  return { state, store, browser, cmd, enable, tick, start: () => service.start(), stop: () => service.stop(), restart() { service.stop(); service = build(); } };
}

test("仅同一页面明确确认尚未过期且内容相符的预览可启用，启动、预览和暂停不发消息", async () => {
  const { state, cmd, tick, restart } = fixture();
  await tick(10, 8);
  expect(state.requests).toBe(0);
  const { preview } = await cmd("preview", { settings: config });
  const params = { token: preview!.token, settings: config, confirmed: true };
  expect(preview!.jobs).toEqual([initial]);
  await expect(cmd("enable", params, "other")).rejects.toThrow(/过期/);
  await expect(cmd("enable", { ...params, confirmed: false })).rejects.toThrow(/确认/);
  await expect(cmd("enable", { ...params, settings: { ...config, limit: 10 } })).rejects.toThrow(/确认/);
  const dashboard = await cmd("enable", params);
  expect(dashboard.nextApply).toBe(at(10, 9));
  expect(dashboard.entries[0].status).toBe("baseline");
  expect(JSON.stringify(dashboard)).not.toContain("local");
  await expect(cmd("enable", params)).rejects.toThrow();
  await tick(10, 9);
  await cmd("pause");
  state.jobs.push(one);
  restart();
  expect((await tick(11, 10)).enabled).toBe(false);
  expect(state.calls).toEqual([]);
  const next = await cmd("preview", { settings: config });
  state.now += 660000;
  await expect(cmd("enable", { ...params, token: next.preview!.token })).rejects.toThrow(/过期/);
});

test("多规则、同岗位不同追踪串、同时触发、重启补跑及每日限额均去重", async () => {
  const { state, enable, tick, restart, store } = fixture();
  await enable({ ...config, rules: [rule, rule] });
  state.jobs = [initial, one, { ...one, url: one.url + "?trk=1" }, two];
  restart();
  await Promise.all([tick(10, 10), tick(10, 10)]);
  expect(state.calls).toEqual(["fresh_1:greet"]);
  expect(store.read()?.entries).toHaveLength(3);
  if (process.platform !== "win32") {
    expect(statSync(store.dir).mode & 0o777).toBe(0o700);
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
  }
  restart();
  await tick(10, 11);
  expect(state.calls).toHaveLength(1);
  await tick(11, 9);
  expect(state.calls).toEqual(["fresh_1:greet", "fresh_2:greet"]);
});

test("即使搜索没有新增仍独立跟踪；手动刷新不外发，仅在可发时自动发匹配版本一次", async () => {
  const { state, enable, cmd, tick, restart } = fixture();
  await enable();
  state.jobs.push(one);
  const after = await tick(10, 9);
  const entry = after.entries[1];
  expect(entry.events.map(e => e.text)).toContain("你好");
  expect(entry.status).toBe("greeted");
  expect(entry.resume).toBe("locked");
  state.checks.set(one.id, ready);
  const refreshed = await cmd("refresh");
  expect(refreshed.entries[1].status).toBe("replied");
  expect(state.calls).toEqual(["fresh_1:greet"]);
  restart();
  const tracked = await tick(10, 14);
  expect(tracked.entries[1]).toMatchObject({ status: "replied", resume: "sent", version: config.resume });
  state.checks.set(one.id, { contact: "unknown", resume: "unknown" });
  await tick(11, 9);
  const later = await tick(11, 14);
  expect(later.entries[1]).toMatchObject({ status: "replied", resume: "sent" });
  expect(state.calls).toEqual(["fresh_1:greet", "fresh_1:resume"]);
  expect(state.requests).toBe(3);
});

test("旁观导入与基线合并，保留自荐正文、时间。历史与新发现但本人手投的岗位均不补发", async () => {
  const { state, cmd, tick, enable } = fixture();
  await enable();
  state.past = [{ ...initial, status: "greeted", at: at(10, 7), texts: ["你好", "自荐"], textAts: [at(10, 7), at(10, 8)] }];
  for (let n = 0; n < 2; n++) {
    const prev = await cmd("history", { day: "2026-10-10" });
    await cmd("import", { token: prev.history!.token });
  }
  state.jobs.push(one);
  state.checks.set(initial.id, ready);
  state.checks.set(one.id, ready);
  await tick(10, 9);
  const dashboard = await tick(10, 14);
  expect(dashboard.entries).toHaveLength(2);
  expect(dashboard.entries[0].events.filter(e => e.text === "自荐").map(e => e.at)).toEqual([at(10, 8)]);
  expect(dashboard.entries.every(e => e.status === "replied")).toBe(true);
  expect(state.calls).toEqual([]);
});

test("平台明确拒绝后须本人请求重试并二次核实；排队后手投立刻阻止外发", async () => {
  const { state, cmd, tick, enable, browser } = fixture();
  await enable();
  state.jobs.push(one);
  browser.send = async () => ({ contact: "unknown", failed: true, reason: "条件不满足", resume: "unknown" });
  expect((await tick(10, 9)).entries[1]).toMatchObject({ status: "failed", reason: "条件不满足", retryable: true });
  state.checks.set(one.id, { contact: "unknown", resume: "unknown" });
  await expect(cmd("retry", { id: one.id })).rejects.toThrow();
  state.checks.set(one.id, fresh);
  expect((await cmd("retry", { id: one.id })).entries[1].status).toBe("pending");
  state.checks.set(one.id, { ...greeted, read: true });
  expect((await tick(11, 9)).entries[1].status).toBe("read");
  expect(state.calls).toEqual([]);
});

test("中断恢复时发送意图已持久化，重启只核对，不重放也不补附件", async () => {
  const { state, cmd, tick, enable, browser, store, restart } = fixture();
  await enable();
  state.jobs.push(one);
  let snapshot: string;
  browser.send = async (_j, _a, _k, _v, guard) => {
    guard();
    snapshot = JSON.stringify(store.read());
    throw new Error("断线，包含不应外泄的调试内容");
  };
  expect((await tick(10, 9)).enabled).toBe(false);
  writeFileSync(store.path, snapshot!);
  restart();
  expect((await cmd("state")).entries[1]).toMatchObject({ status: "unknown", retryable: false });
  await expect(cmd("retry", { id: one.id })).rejects.toThrow();
  state.checks.set(one.id, ready);
  const after = await tick(10, 14);
  expect(after.entries[1].status).toBe("replied");
  expect(after.entries[1].events.map(e => e.label).join()).not.toContain("调试内容");
  expect(state.calls).toEqual([]);
});

test("登录过期、验证、频控和换号均暂停，检查失败不写成功", async () => {
  for (const code of ["login", "challenge", "limit", "account"] as const) {
    const { state, browser, enable, tick, restart } = fixture();
    await enable();
    if (code === "account") state.account = "different";
    else browser.search = async () => { throw new BossBlock(code); };
    expect(await tick(10, 9)).toMatchObject({ enabled: false, problem: new BossBlock(code).message });
    restart();
    expect((await tick(11, 9)).enabled).toBe(false);
    expect(state.warnings).toBe(1);
    expect(state.calls).toEqual([]);
  }
});

test("发送前暂停和跳过即时生效，不能点击早已打开的页面", async () => {
  for (const action of ["pause", "skip"]) {
    const { state, browser, enable, tick, cmd } = fixture();
    await enable();
    state.jobs.push(one);
    browser.send = async (j, _a, _k, _v, guard) => {
      await cmd(action, { id: j.id });
      guard();
      state.calls.push("不应执行");
      return greeted;
    };
    await tick(10, 9);
    expect(state.calls).toEqual([]);
  }
});

test("岗位规则和 URL 严格匹配，不拉取任意链接、不放宽未知薪资、不接受用户凭据", () => {
  for (const url of ["http://www.zhipin.com", rule.url.replace("www.", "www.zhipin.com@evil."), rule.url + "&token=test",
    rule.url + "&query=abc", rule.url.replace("www.", "user@www."), rule.url.replace("/jobs", "/chat")]) {
    expect(() => settings({ ...config, rules: [{ ...rule, url }] })).toThrow();
  }
  expect(matches(one, rule)).toBe(true);
  for (const diff of [{ city: "" }, { title: "程序员" }, { company: "外包" }, { salary: "50-100K" }, { salary: "面议" }])
    expect(matches({ ...one, ...diff }, rule)).toBeFalsy();
  for (const invalid of [{ limit: 0 }, { limit: 1.5 }, { applyAt: "25:00" }, { trackAt: "09:00" }, { resume: "/private/file" }])
    expect(() => settings({ ...config, ...invalid })).toThrow();
});

test("跨日休眠只补最近一次到点的投递，过期跟踪等正常时刻", async () => {
  const { state, tick, restart, enable } = fixture();
  await enable();
  restart();
  state.jobs.push(one);
  const current = await tick(13, 10);
  expect(current.nextApply).toBe(at(14, 9));
  expect(current.lastTrack).toBeUndefined();
  expect(state.calls).toEqual(["fresh_1:greet"]);
  expect((await tick(13, 14)).lastTrack).toBe(at(13, 14));
});

test("多规则中任一空列表不能变成首次全投，改筛选后旧队列失效", async () => {
  const { state, browser, cmd, tick, enable } = fixture();
  const search = browser.search;
  browser.search = async url => url.includes("second") ? { account: "local", jobs: [] } : search(url);
  await expect(enable({ ...config, rules: [rule, { ...rule, url: rule.url.replace("QA", "second") }] })).rejects.toThrow(/基线/);
  await enable();
  state.jobs.push(one, two);
  await tick(10, 9);
  await cmd("pause");
  await enable({ ...config, rules: [{ ...rule, aboveK: 51 }] });
  expect((await tick(11, 9)).entries[2].status).toBe("skipped");
  expect(state.calls).toEqual(["fresh_1:greet"]);
});

test("外发控制点之前登录失效未占额度，恢复登录后需核对并显式重试", async () => {
  const { state, browser, store, tick, cmd, enable } = fixture();
  const send = browser.send;
  browser.send = async (_j, _a, _k, _v, guard) => { guard(false); throw new BossBlock("login"); };
  await enable();
  state.jobs.push(one);
  const stopped = await tick(10, 9);
  expect(stopped.enabled).toBe(false);
  expect(stopped.entries[1]).toMatchObject({ status: "failed", retryable: true });
  expect(store.read()?.quota).toBeUndefined();
  browser.send = send;
  await enable();
  await cmd("retry", { id: one.id });
  await tick(11, 9);
  await tick(12, 9);
  expect(state.calls).toEqual(["fresh_1:greet"]);
});

test("跳过发送中的单岗只取消当前岗位，同轮其他匹配仍执行", async () => {
  const { state, browser, tick, cmd, enable } = fixture();
  const send = browser.send;
  browser.send = async (j, a, k, v, guard) => {
    if (j.id === one.id) await cmd("skip", { id: j.id });
    return send(j, a, k, v, guard);
  };
  await enable();
  state.jobs.push(one, two);
  const end = await tick(10, 9);
  expect(end.enabled).toBe(true);
  expect(end.entries[1]).toMatchObject({ status: "skipped", stopped: true });
  expect(state.calls).toEqual(["fresh_2:greet"]);
});

test("附件请求不等于简历送达，重复刷新和页面状态回退均不能再次提交申请", async () => {
  const { state, browser, tick, enable } = fixture();
  await enable();
  state.jobs.push(one);
  await tick(10, 9);
  state.checks.set(one.id, ready);
  browser.send = async (_j, _a, action, _v, guard) => {
    guard(false); guard(true);
    state.calls.push("request:" + action);
    return { ...ready, resume: "requested" };
  };
  expect((await tick(10, 14)).entries[1].resume).toBe("requested");
  expect((await tick(11, 14)).entries[1].resume).toBe("requested");
  state.checks.set(one.id, sent);
  expect((await tick(12, 14)).entries[1].resume).toBe("sent");
  expect(state.calls).toEqual(["fresh_1:greet", "request:resume"]);
});

test("导入后可在未启用时刷新；历史先失败后成功合并，保留失败历史", async () => {
  const { state, cmd } = fixture();
  const past = async () => {
    const result = await cmd("history", { day: "2026-10-10" });
    return cmd("import", { token: result.history!.token });
  };
  state.past = [{ ...one, at: at(10, 6), status: "failed", texts: [], reason: "不匹配" }];
  await past();
  state.past = [{ ...one, at: at(10, 7), status: "greeted", texts: ["你好"] }];
  const row = (await past()).entries[0];
  expect(row.status).toBe("greeted");
  expect(row.events.some(e => e.label === "不匹配")).toBe(true);
  state.checks.set(one.id, ready);
  expect((await cmd("refresh")).entries[0].status).toBe("replied");
  expect(state.calls).toEqual([]);
});

test("实际定时器启动后读取持久排期并自动补跑，无需调用手动 tick", async () => {
  const { state, enable, start, stop, restart, cmd } = fixture();
  await enable();
  state.jobs.push(one);
  state.now = at(10, 10);
  restart();
  start();
  try {
    for (let n = 0; n < 100 && !(await cmd("state")).lastApply; n++) await Bun.sleep(20);
    expect((await cmd("state")).nextApply).toBe(at(11, 9));
    expect(state.calls).toEqual(["fresh_1:greet"]);
  } finally { stop(); }
});

test("附件提交后的未知结果不会因重启、页面仍显示可发或本人重启排期而重放", async () => {
  const { state, browser, tick, enable, cmd, restart } = fixture();
  await enable();
  state.jobs.push(one);
  await tick(10, 9);
  state.checks.set(one.id, ready);
  browser.send = async (_job, _account, _action, _content, guard) => {
    guard(true);
    state.calls.push("attachment");
    throw new Error("模拟回执丢失");
  };
  const stopped = await tick(10, 14);
  expect(stopped.enabled).toBe(false);
  expect(stopped.entries[1].reason).toContain("未知");
  restart();
  await enable();
  await tick(11, 14);
  expect(state.calls).toEqual(["fresh_1:greet", "attachment"]);
  await expect(cmd("retry", { id: one.id })).rejects.toThrow();
  state.checks.set(one.id, sent);
  expect((await cmd("refresh")).entries[1]).toMatchObject({ resume: "sent", version: config.resume });
});

test("预览样本只读详情，不进入已联系的会话；过期或换账号不授权", async () => {
  const { cmd, browser, state } = fixture();
  browser.inspect = async (_job, _account, previewGreeting) => {
    expect(previewGreeting).toBe("");
    return greeted;
  };
  const { preview } = await cmd("preview", { settings: config });
  expect(preview!.sample?.contact).toBe("contacted");
  await cmd("login");
  await expect(cmd("enable", { settings: config, token: preview!.token, confirmed: true })).rejects.toThrow(/过期/);
  expect(state.calls).toHaveLength(0);
});

test("接管内置台账保留记录但不继承投递授权；同次安装重启保留，停用或更换安装不恢复", async () => {
  const f = fixture();
  const old = await f.enable();
  f.stop();
  const open = (installation: string) => new BossService({
    installation, store: f.store, browser: f.browser, now: () => f.state.now, alert() {}, history: async () => [],
  });
  const panel = open("first");
  const state = await panel.command({ action: "state" }, "ui");
  expect(state.entries).toEqual(old.entries);
  expect(state.settings).toEqual(old.settings);
  expect(state.enabled).toBe(false);
  const approve = async (s: BossService) => {
    const { preview } = await s.command({ action: "preview", settings: config }, "ui");
    await s.command({ action: "enable", token: preview!.token, settings: config, confirmed: true }, "ui");
  };
  await approve(panel);
  panel.stop();
  const restarted = open("first");
  expect((await restarted.command({ action: "state" }, "ui")).enabled).toBe(true);
  restarted.stop(true);
  expect(f.store.read()!.enabled).toBe(false);
  const again = open("first");
  await approve(again);
  again.stop();
  const changed = open("second");
  expect((await changed.command({ action: "state" }, "ui")).enabled).toBe(false);
  changed.stop();
  expect(f.state.calls).toEqual([]);
});

test("调度开始后外部停用插件，在提交动作前再次确认安装仍有效", async () => {
  let active = true;
  const { state, browser, enable, tick } = fixture(() => active);
  await enable();
  state.jobs.push(one);
  let checked = false;
  browser.send = async (_job, _account, _kind, _content, guard) => {
    checked = true;
    active = false;
    guard();
    state.calls.push("不应执行");
    return greeted;
  };
  await expect(tick(10, 9)).rejects.toThrow();
  expect(checked).toBe(true);
  expect(state.calls).toEqual([]);
});
