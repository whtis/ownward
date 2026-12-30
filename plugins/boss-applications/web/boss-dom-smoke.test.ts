import { beforeEach, expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../../web/test/dom-harness.ts";
import type { Dashboard, Entry, Settings } from "../src/types.ts";

const rules: Settings = {
  rules: [{ url: "https://www.zhipin.com/web/geek/jobs?city=101010100&query=test", city: "北京", aboveK: 0, include: ["支持"], exclude: [] }],
  limit: 1, applyAt: "09:00", trackAt: "18:00", greeting: "", resume: "",
};
const entry: Entry = {
  company: "示例公司", title: "技术支持", city: "北京", salary: "20-30K",
  id: "job-01", url: "https://www.zhipin.com/job_detail/job-01.html",
  status: "greeted", resume: "locked", at: 1, events: [{ at: 2, label: "平台显示已发文字", text: "您好！" }],
};
let data: Dashboard;
const { h, mount, click, inputValue, until, calls } = useDomHarness({
  cleanupEach: true, lang: "zh-CN", url: "http://127.0.0.1:4517/api/plugins/boss-applications/local-panel/",
  fetch({ path, method, body }) {
    if (path !== "/api/plugins/boss-applications/local-panel/action") return undefined;
    expect(method).toBe("POST");
    switch (body.action) {
      case "preview": return { ...data, preview: { token: "read-only", jobs: [entry], total: 4 } };
      case "history": return { ...data, history: { token: "past", rows: [{ ...entry, texts: ["您好！"] }] } };
      case "import": data.entries = [entry]; break;
      case "enable": data.enabled = true; data.settings = body.settings; break;
      case "pause": data.enabled = false; break;
      case "refresh":
        data.enabled = false;
        data.problem = "已暂停等待登录";
        return jsonRes({ error: "请在专窗登录" }, 409);
    }
    return data;
  },
});

const bossCalls = () => calls.filter(c => c.path === "/api/plugins/boss-applications/local-panel/action").map(c => c.body);
const actions = () => bossCalls().map(c => c.action);
beforeEach(() => {
  calls.length = 0;
  data = { enabled: false, timezone: "Asia/Shanghai", entries: [] };
});

const button = (name: string) => `[data-act="${name}"]`;
const confirmButton = ".nx-set-confirm-acts .nx-btn.primary";

async function open() {
  const { BossPanel } = await import("./BossPanel.tsx");
  const { ConfirmHost } = await import("../../../web/src/settings/Confirm.tsx");
  expect(bossCalls()).toEqual([]);
  const root = await mount(h("div", {}, h(BossPanel, {}), h(ConfirmHost, {})));
  await until(() => root.querySelector(".nx-boss"));
  return root;
}

test("主动打开才加载，授权预览与规则绑定，登录不重置输入，取消不会启用", async () => {
  const root = await open();
  expect(actions()).toEqual(["state"]);
  const inputs = root.querySelectorAll(".nx-boss-rule input");
  await inputValue(inputs[0], rules.rules[0]!.url);
  await inputValue(inputs[1], rules.rules[0]!.city);
  await inputValue(inputs[3], "支持");
  await click(button("login"));
  expect(root.querySelector<HTMLInputElement>(".nx-boss-rule input")?.value).toBe(rules.rules[0]!.url);
  await click(button("preview"));
  expect(bossCalls().at(-1)).toEqual({ action: "preview", settings: rules });
  expect(root.querySelector(".nx-boss-review")?.textContent).toContain("技术支持");
  await inputValue(root.querySelector(".nx-boss-grid input[maxlength]") ?? inputs[1], "厦门");
  expect(root.querySelector(button("enable"))).toBeNull();
  await inputValue(inputs[1], rules.rules[0]!.city);
  await click(button("preview"));
  await click(button("enable"));
  expect(root.querySelector(".nx-set-confirm-body")?.textContent).toContain("无需逐条确认");
  expect(root.querySelector(".nx-set-confirm-body")?.textContent).toContain("不发送附件简历");
  await click(".nx-set-confirm-acts .nx-btn.ghost");
  expect(actions()).not.toContain("enable");
  await click(button("enable"));
  await click(confirmButton);
  expect(bossCalls().at(-1)).toEqual({ action: "enable", token: "read-only", confirmed: true, settings: rules });
  await click(button("pause"));
  expect(actions().at(-1)).toBe("pause");
  expect(root.querySelector<HTMLInputElement>(".nx-boss-rule input")?.value).toBe(rules.rules[0]!.url);
});

test("旁观导入只发预览凭据，沟通和附件独立显示，筛选和展开历史不打接口", async () => {
  const root = await open();
  await click(".nx-boss-import summary");
  await click(button("history"));
  expect(root.querySelector(".nx-boss-past")?.textContent).toContain("您好！");
  await click(button("import"));
  expect(bossCalls().at(-1)).toEqual({ action: "import", token: "past" });
  const row = root.querySelector(".nx-boss-record")!;
  expect(row.textContent).toContain("已打招呼");
  expect(row.textContent).toContain("暂不可发简历");
  expect(row.querySelector("a")?.getAttribute("href")).toBe(entry.url);
  await click(row.querySelector("summary"));
  expect(row.querySelector("blockquote")?.textContent).toBe("您好！");
  await inputValue(root.querySelector('.nx-boss input[type="search"]'), "无匹配");
  expect(root.querySelector(".nx-boss-record")).toBeNull();
  expect(actions()).toEqual(["state", "history", "import"]);
});

test("核实重试与跳过需确认，刷新失败只重读状态并显示暂停原因", async () => {
  data = { ...data, enabled: true, settings: rules, entries: [{ ...entry, status: "failed", retryable: true, reason: "加载失败" }] };
  const root = await open();
  expect(root.querySelector(".nx-boss-error")?.textContent).toBe("加载失败");
  await click(".nx-boss-record summary");
  await click(button("retry"));
  expect(actions()).toEqual(["state"]);
  await click(confirmButton);
  expect(bossCalls().at(-1)).toEqual({ action: "retry", id: entry.id });
  await click(button("skip"));
  await click(confirmButton);
  expect(bossCalls().at(-1)).toEqual({ action: "skip", id: entry.id });
  await click(button("refresh"));
  expect(actions().slice(-2)).toEqual(["refresh", "state"]);
  expect(root.textContent).toContain("已暂停等待登录");
  expect(root.textContent).toContain("请在专窗登录");
  expect(root.querySelector(button("pause"))).toBeNull();
});
