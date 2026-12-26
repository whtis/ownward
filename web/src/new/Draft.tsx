// 选定角色后先写草稿，发送成功再打开对应的执行会话。
import type { ComponentChildren } from "preact";
import { useEffect } from "preact/hooks";
import type { EngineTuple } from "../EngineTuplePicker.tsx";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { boostSessionPoll } from "../work/session-optimistic.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { BackButton } from "../work/BackButton.tsx";
import { Composer } from "../work/Composer.tsx";
import { RoleAv, RoleCard } from "../roles/bits.tsx";
import { roleHue } from "../roles/model.ts";
import { loadRoles, roleById, roles, rolesError } from "../roles/store.ts";
import type { ComposerImage } from "../work/images.ts";
import { caps, resolveDraftEngineDefault } from "./catalog.ts";

export const pseudoItem = (id: string, roleName: string, project = ""): WorkItem => ({
  id, kind: "task", title: "", who: { roleName, project }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 0, links: { sessionId: "" }, seen: true, fresh: false, acts: [],
});

export function DraftHead({ name, sub, av, acts }: { name: string; sub: string; av: ComponentChildren; acts?: ComponentChildren }) {
  return (
    <header class="nx-item-head">
      <BackButton />
      {av}
      <div class="nx-item-titles"><h1 id="nx-item-title" class="nx-item-title">{name}</h1><div class="nx-item-sub"><span>{sub}</span></div></div>
      {acts}
    </header>
  );
}

const wireImages = (images: ComposerImage[]) => images.map(({ media_type, data }) => ({ media_type, data }));

async function sendRole(roleId: string, text: string, images: ComposerImage[], engine?: EngineTuple, uploadScope?: string): Promise<boolean> {
  const r = await postResult<{ taskId?: string; msg?: string }>("/api/assistant/dispatch-role", { roleId, text, ...(engine && { engine }), ...(images.length ? { images: wireImages(images) } : {}), ...(uploadScope ? { uploadScope } : {}) });
  if (!r.ok) { toast(t(r.msg || "没派出去"), "bad"); return false; }
  toast(t(r.msg || "已派出"));
  if (r.taskId) boostSessionPoll(r.taskId);
  void refreshWork();
  // 新卡由 SSE 推上看板；还没到的这一两秒，选中逻辑会先按任务号去拉详情
  if (r.taskId) navigate({ item: r.taskId, view: "chat", turn: null }, { replace: true });
  else navigate({ item: null }, { replace: true });
  return true;
}

export function Draft({ itemId }: { itemId: string }) {
  const roleId = itemId.startsWith("new:role:") ? itemId.slice("new:role:".length) : "";
  useEffect(() => { if (roleId && !roles.value) void loadRoles(); }, [roleId]);
  const role = roleById(roleId);
  const missing = !!roles.value && !role;
  const ds = daemonState.value;
  const defaultEngine = resolveDraftEngineDefault(
    {
      activeEngine: ds?.activeEngine,
      role,
      dispatchDefaults: ds?.dispatchDefaults as { provider?: string; codex?: boolean; model?: string; effort?: string } | undefined,
    },
    caps.value,
  );
  return (
    <section class="nx-item nx-draft" aria-labelledby="nx-item-title">
      <DraftHead name={role?.name || roleId} sub={t("新建会话")} av={<RoleAv name={role?.name || roleId} color={role ? roleHue(role) : undefined} size={36} />} />
      <div class="nx-scroll"><div class="nx-draft-body">
        {role ? <RoleCard role={role} /> : <div class="nx-state" data-state={missing || rolesError.value ? "error" : "loading"}>{missing ? t("这个角色读不到了（可能刚被归档）") : rolesError.value || t("正在载入角色…")}</div>}
        <p class="nx-dim">{t("直接派给它：发出去就是一个新会话，在右侧单独跟进。")}</p>
      </div></div>
      <Composer item={pseudoItem(itemId, role?.name || roleId, role?.primaryProject)} target={{ kind: "assistant" }} dev={null} busy={missing}
        defaultEngine={defaultEngine} emptyEngineLabel={t("默认引擎")}
        placeholder={t("跟 {0} 说要办的事（Enter 发送，Shift+Enter 换行）", role?.name || roleId)} onSend={(text, imgs, _cmid, engine, uploadScope) => sendRole(roleId, text, imgs, engine, uploadScope)} />
    </section>
  );
}
