import { join } from "node:path";
import type { LocalPanel, LocalPanelContext } from "../../../src/plugins/local-panels.ts";
import { ChromeBoss } from "./browser.ts";
import { readBossHistory } from "./history.ts";
import { LocalStore } from "./ledger.ts";
import { InputError } from "./policy.ts";
import { BossService } from "./service.ts";
import { BossBlock } from "./types.ts";

// 旧宿主只认通用 setup 钩子，明确提示不兼容，避免显示“运行中”却没有面板。
export function setup(): never {
  throw new Error("此插件需要支持本机面板的 Ownward 版本，请先升级工作台");
}

// 沿用原来的本机私有目录，安装包里没有台账和浏览器资料。通知不携带求职信息。
export function startLocalPanel(ctx: LocalPanelContext): LocalPanel {
  const store = new LocalStore(join(ctx.dataRoot, "secrets", "boss"));
  const alert = () => ctx.notify("本机自动任务需要处理，请在本机工作台的插件中查看");
  const service = new BossService({
    store, now: Date.now, alert, history: readBossHistory,
    browser: new ChromeBoss(join(store.dir, "chrome")),
    installation: ctx.installation, active: ctx.active,
  });
  service.start();
  return {
    stop(reason) { service.stop(reason === "removed"); },
    async command(input, session) {
      try { return Response.json(await service.command(input, session)); }
      catch (err) {
        if (err instanceof InputError || err instanceof BossBlock) return Response.json({ error: err.message }, { status: 409 });
        return Response.json({ error: "操作失败，请检查本机 Chrome、旁观记录或私有台账" }, { status: 500 });
      }
    },
  };
}
