// 角色这一块的入口（new/pane.tsx 懒加载，地址 item 前缀 roles / role:）：
//   roles        角色列表（设置页、＋ 浮层的「管理角色」链到这里）
//   role:+new    新建角色（「+」不在角色 id 的字符集里，不会和叫 new 的角色撞）
//   role:<id>    角色页
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { takeRoleCreationPrefill } from "./store.ts";
import { goBack, navigate, route } from "../router.ts";
import { DraftHead } from "../new/Draft.tsx";
import { RoleList, NEW_ROLE_ITEM } from "./RoleList.tsx";
import { RoleForm } from "./RoleForm.tsx";
import { RolePage } from "./RolePage.tsx";
import { RoleBadge } from "./ui.tsx";

export { NEW_ROLE_ITEM };

export function RolesPane({ itemId }: { itemId: string }) {
  const [prefill] = useState(() => itemId === NEW_ROLE_ITEM ? takeRoleCreationPrefill() : null);
  if (itemId === "roles") return <RoleList />;
  if (itemId === NEW_ROLE_ITEM) {
    return (
      <section class="nx-item nx-roles" aria-labelledby="nx-item-title">
        <DraftHead name={t("新建角色")} sub={t("建好后派任务、开对话都能带上它的记忆")} av={<RoleBadge icon="star" size={36} />} />
        <div class="nx-scroll"><RoleForm role={null} initialName={prefill?.name} onCancel={() => route.value.tab === "roles" ? goBack() : navigate({ item: "roles" })} onDone={(id) => {
          if (id) prefill?.onCreated(id);
          navigate({ item: route.value.tab === "roles" ? (id ? `role-chat:${id}` : null) : (id ? `role:${id}` : "roles") }, { replace: true });
        }} /></div>
      </section>
    );
  }
  const id = itemId.slice("role:".length);
  return <RolePage key={id} id={id} />;
}
