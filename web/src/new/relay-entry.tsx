// 抽屉「任务」页的两个动作（W2）：
//   分叉 → POST /api/dev/fork：带着完整上下文新开一个任务会话，原会话不打断、不抢输入权，成功就选中新会话；
//   接力到另一引擎 → 小面板（Relay.tsx，按需加载）选引擎 / 模型 / 深度 → POST /api/dev/handoff。
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { ChunkFailed } from "../lazy.tsx";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { DevMessages } from "../types.ts";

export async function forkSession(id: string): Promise<boolean> {
  const r = await postResult<{ msg?: string; task?: { id: string } }>("/api/dev/fork", { id });
  toast(t(r.msg || (r.ok ? "已分叉到新会话" : "分叉失败")), r.ok ? "info" : "bad");
  if (!r.ok || !r.task?.id) return false;
  await refreshWork();
  navigate({ item: r.task.id, view: "chat", turn: null });
  return true;
}

type PopProps = { sessionId: string; dev: DevMessages; onClose: () => void };
const Pop = signal<FunctionComponent<PopProps> | null>(null), popErr = signal("");
export function LazyHandoff(p: PopProps) {
  const C = Pop.value;
  if (C) return <C {...p} />;
  if (!popErr.value) import("./Relay.tsx").then((m) => { Pop.value = m.HandoffPop; }, (e) => { popErr.value = String((e as Error)?.message || e); });
  return <div class="nx-pop nx-pop-down" role="dialog">{popErr.value ? <ChunkFailed err={popErr.value} compact /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}</div>;
}
