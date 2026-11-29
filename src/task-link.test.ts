// 任务深链：写的地方和读的地方必须是同一个参数。写成 task= 时飞书卡片点开只到任务页，不选中任务（2026-11-02 实测）。
// W5 起 / 是新前端：链接拼新路由 ?tab=work&item=<id>&view=chat；旧形状 ?tab=tasks&session= 只由新前端的映射表兼容。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { taskLink } from "./util.ts";
import { parseRoute } from "../web/src/route.ts";
import { appLinkForWorkbenchUrl } from "./app-links.ts";

const root = join(import.meta.dir, "..");
describe("taskLink", () => {
  test("拼新前端的 item=，id 做转义", () => {
    expect(taskLink("20261102-ab12")).toEndWith("/?tab=work&item=20261102-ab12&view=chat");
    expect(taskLink("a b")).toEndWith("item=a%20b&view=chat");
  });
  test("新前端按原样读出这件事，App 深链也认得", () => {
    const u = new URL(taskLink("20261102-ab12"));
    expect(parseRoute(u.search)).toMatchObject({ tab: "work", item: "20261102-ab12", view: null, drawer: null });
    expect(appLinkForWorkbenchUrl(u.toString(), `${u.origin}/`)).toBe("ownward://item/20261102-ab12?view=chat");
  });
  test("服务端不再手拼旧形状的工作台链接", () => {
    for (const f of ["src/daemon.ts", "src/util.ts", "src/heartbeat.ts", "src/watchdog.ts", "src/pipeline-runner.ts", "src/lark-cards.ts", "src/notify.ts"]) {
      const src = readFileSync(join(root, f), "utf8");
      expect(src).not.toMatch(/tab=tasks|tab=chat|tab=roles|tab=system|tab=pr\b|tab=lark|tab=mail|tab=feed/);
    }
  });
});
