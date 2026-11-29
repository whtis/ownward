// 角色页的小件：带自配图标与主色的头像（role.icon / role.color，都过白名单）、页内确认块（危险动作不用 confirm()）。
import type { ComponentChildren } from "preact";
import { t } from "../i18n.ts";
import { ROLE_ICON_PATHS, safeColor, safeIcon } from "./page-model.ts";

export function RoleIcon({ icon, size = 18 }: { icon?: string; size?: number }) {
  // 路径是本文件的静态常量，icon 只做白名单查表：手改坏的 role.json 拿不到任意标记
  return <svg class="nx-rl-ic" viewBox="0 0 20 20" width={size} height={size} aria-hidden="true" dangerouslySetInnerHTML={{ __html: ROLE_ICON_PATHS[safeIcon(icon)] }} />;
}
export function RoleBadge({ icon, color, size = 32 }: { icon?: string; color?: string; size?: number }) {
  return <span class="nx-rl-av" style={`--rc:${safeColor(color)};width:${size}px;height:${size}px`}><RoleIcon icon={icon} size={Math.round(size * 0.56)} /></span>;
}

/** 页内确认：说清后果，主按钮 + 取消。busy 时两个都禁，防连点 */
export function Confirm({ text, yes, onYes, onNo, busy, tone = "danger" }: { text: ComponentChildren; yes: string; onYes: () => void; onNo: () => void; busy?: boolean; tone?: "danger" | "primary" }) {
  return (
    <div class="nx-confirm" role="alertdialog" aria-label={yes}>
      <div>{text}</div>
      <div class="nx-pane-acts">
        <button type="button" class={`nx-btn sm ${tone}`} disabled={busy} data-confirm="yes" onClick={onYes}>{t(yes)}</button>
        <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={onNo}>{t("取消")}</button>
      </div>
    </div>
  );
}
