// 输入框上方那一行（只在真正的角色会话里出现）：左边「当前：角色聊天 / 事项标题 ▾」快捷切换，右边「＋ 新建事项」。
// 这里只放常驻的触发条（轻）；下拉内容在 QuickMenu 的独立 chunk 里，挂载就预取、点开即用——首屏预算不因它变重。
// 点「＋ 新建事项」只进待填写的新事项页（new:role:<id>），发出去才建；不复制 / 清空当前草稿和聊天，也不 /new。
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { lazyPage } from "../lazy.tsx";
import { navigate } from "../router.ts";
import { roleById } from "../roles/store.ts";
import { roleUsable } from "../roles/model.ts";
import { topLayer } from "../a11y.ts";
import type { WorkItem, WorkItemDetail } from "../types.ts";
import { headlineOf } from "../work/list-model.ts";
import { newWorkItem, roleKey } from "./model.ts";
import { roleSummaries } from "./store.ts";

export interface QuickMenuProps {
  roleId: string; roleKey: string; mainTaskId: string; isMain: boolean; current: WorkItem; onClose: () => void;
}
const QuickMenu = lazyPage<QuickMenuProps>(() => import("./QuickMenu.tsx").then((m) => m.QuickMenu), { quiet: true });

export function QuickSwitch({ item, task }: { item: WorkItem; task: WorkItemDetail | null }) {
  const roleId = item.who?.roleId || task?.roleId || "";
  if (!roleId || item.kind !== "task") return null;
  return <QuickTrigger item={item} task={task} roleId={roleId} />;
}

function QuickTrigger({ item, task, roleId }: { item: WorkItem; task: WorkItemDetail | null; roleId: string }) {
  const key = roleKey(roleId);
  const role = roleById(roleId);
  const summary = roleSummaries.summaries.value.find((s) => s.roleId === roleId);
  const mainTaskId = role?.mainTaskId || summary?.mainTaskId || "";
  const isMain = item.id === mainTaskId || task?.kind === "role-main";
  const canCreate = !!role && roleUsable(role);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null), wrap = useRef<HTMLDivElement>(null);

  // 下拉那一块按需加载：挂载就预取（点开时不用等），失败不影响触发条
  useEffect(() => { QuickMenu.preload(); }, []);
  // 打开时：点外部关闭；Esc 只关这一层并把焦点还给触发条（更上层弹层先处理）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      const top = topLayer(document);
      if (top && !top.contains(wrap.current)) return;
      e.preventDefault(); e.stopPropagation();
      setOpen(false); trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); };
  }, [open]);

  return (
    <div ref={wrap} class="nx-rw-quick">
      <button ref={trigger} type="button" class="nx-rw-quick-trigger" aria-haspopup="menu" aria-expanded={open}
        title={t("切换这个角色的会话")} onClick={() => { QuickMenu.preload(); setOpen(!open); }}>
        <span class="nx-rw-quick-k">{t("当前：")}</span>
        <span class="nx-rw-quick-cur">{isMain ? t("角色聊天") : headlineOf(item)}</span>
        <span class="nx-rw-quick-caret" aria-hidden="true">▾</span>
      </button>
      <button type="button" class="nx-btn sm ghost nx-rw-quick-new" disabled={!canCreate}
        aria-label={t("为这个角色新建会话")} title={canCreate ? t("为这个角色新建会话") : t("这个角色已归档或暂时不能派发任务")}
        onClick={() => navigate({ item: newWorkItem(key), turn: null, drawer: null })}>＋ {t("新建会话")}</button>
      {open && <QuickMenu roleId={roleId} roleKey={key} mainTaskId={mainTaskId} isMain={isMain} current={item} onClose={() => setOpen(false)} />}
    </div>
  );
}
