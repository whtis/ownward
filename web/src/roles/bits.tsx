// 角色的两个小件：带角色色的头像（与列表头像同一套样式 .nx-av）、名片最小版（是谁、管什么、在哪干活）。
// 角色资料的完整页（记忆候选、最近会话、目录）在 role:<id>（roles/RolePage.tsx，W4），名片上给一条过去的路。
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import type { RoleView } from "../types.ts";
import { avatarChar } from "../work/list-model.ts";
import { roleHue, roleKind } from "./model.ts";

/** kind：assistant = 主助手阿柴头像；chat = 随便问的 ?；dir = 派发的 ⌂ */
export function RoleAv({ name, color, size = 32, kind }: { name: string; color?: string; size?: number; kind?: "assistant" | "chat" | "dir" }) {
  const style = `--c:${color || "var(--text-tertiary)"};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`;
  return (
    <span class={kind === "assistant" ? "nx-av assistant" : "nx-av"} style={style} aria-hidden="true">
      {kind === "assistant" ? <img class="nx-av-img" src="/achai.png" alt="" width={size} height={size} /> : kind === "chat" ? "?" : kind === "dir" ? "⌂" : avatarChar(name)}
    </span>
  );
}

export function RoleCard({ role }: { role: RoleView }) {
  const dirs = role.dirs || [];
  return (
    <div class="nx-rolecard">
      <div class="nx-rolecard-h">
        <RoleAv name={role.name} color={roleHue(role)} size={40} />
        <div class="nx-rolecard-t"><b>{role.name || role.id}</b><span class="nx-dim">{t(roleKind(role))}{role.primaryProject ? ` · ${role.primaryProject}` : ""}</span></div>
      </div>
      {role.description && <p class="nx-rolecard-d">{role.description}</p>}
      <dl class="nx-kvlist">
        {(role.projects || []).length > 0 && <><dt>{t("项目")}</dt><dd>{(role.projects || []).join("、")}</dd></>}
        {dirs.length > 0 && <><dt>{t("目录")}</dt><dd class="mono">{dirs[0]}{dirs.length > 1 ? t(" 等 {0} 个", dirs.length) : ""}</dd></>}
      </dl>
      <a class="nx-link" href={`?tab=work&item=${encodeURIComponent(`role:${role.id}`)}`} onClick={(e) => { e.preventDefault(); navigate({ item: `role:${role.id}` }); }}>{t("看角色资料：记忆候选、会话、目录 ›")}</a>
    </div>
  );
}
