// 地址 item 的前缀 → 中间栏画哪一种页（纯函数，contacts.test.ts 测）。说明见 new/pane.tsx。
export type PaneKind = "draft" | "dir" | "assistant" | "cc" | "pr" | "roles" | "role-chat" | "room";
export function paneKind(item: string | null | undefined): PaneKind | null {
  if (!item) return null;
  if (item === "new:room" || item === "new:workflow" || item.startsWith("room:")) return "room";
  if (item.startsWith("role-chat:")) return "role-chat";
  if (item === "new:dir") return "dir";
  if (item.startsWith("new:role:")) return "draft";
  if (item === "assistant" || item === "new:assistant" || item.startsWith("new:consult:") || item.startsWith("as:")) return "assistant";
  if (item.startsWith("cc:")) return "cc";
  // W4：PR 卡点开是 PR 页（pr:<repo>#<num>，与 work-items.ts 的卡 id 同形）；roles = 角色列表，role:<id> = 角色页（role:new 新建）
  if (item.startsWith("pr:")) return "pr";
  if (item === "roles" || item.startsWith("role:")) return "roles";
  return null;
}

