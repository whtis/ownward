import { join } from "node:path";
import { DATA } from "../util.ts";
import { notify } from "../notify.ts";
import { ChromeBoss } from "./browser.ts";
import { readBossHistory } from "./history.ts";
import { LocalStore } from "./ledger.ts";
import { InputError } from "./policy.ts";
import { BossService } from "./service.ts";
import { BossBlock } from "./types.ts";

let instance: BossService | undefined;

function alert() {
  // 通用通知会进入 feed 和 SSE。具体原因只允许本人到私有面板查看。
  void notify("本机自动任务需要处理，请在本机工作台的设置中查看连接器", {
    key: "private-connector", noLark: true,
  }).catch(() => {});
}

function service() {
  if (!instance) {
    const store = new LocalStore(join(DATA, "secrets", "boss"));
    instance = new BossService({
      store, now: Date.now, alert, history: readBossHistory,
      browser: new ChromeBoss(join(store.dir, "chrome")),
    });
  }
  return instance;
}

export function startBoss() {
  try { service().start(); }
  catch { alert(); throw new Error("private scheduler unavailable"); }
  return () => instance?.stop();
}

export async function routeBoss(req: Request, session: string) {
  const respond = (data: unknown, status = 200) => Response.json(data, {
    status, headers: { "Cache-Control": "private, no-store" },
  });
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return respond({ error: "请求格式不正确" }, 400);
  try {
    return respond(await service().command(body as Record<string, unknown>, session));
  } catch (err) {
    if (err instanceof InputError || err instanceof BossBlock) return respond({ error: err.message }, 409);
    // CDP、文件系统和旁观错误会携带用户路径、URL 或网页片段。
    return respond({ error: "操作失败，请检查本机 Chrome、旁观记录或私有台账" }, 500);
  }
}
