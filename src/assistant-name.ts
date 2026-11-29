// 主助手在界面上的名字（config assistant.name，缺省 Ownward）。单独一个小模块：/api/state（server.ts）也要带，
// 不能为了一个名字把 assistant.ts 那一串依赖拉进 server。
// 2026-11-05 用户点名：主助手叫 Ownward，和「ownward Owner」这个角色撞脸，要能改名。只是显示名：不进角色白名单、不当 id 用。
import { cfg } from "./util.ts";

export const ASSISTANT_NAME_MAX = 40;
export function assistantName(c: { assistant?: { name?: unknown } } = cfg): string {
  const n = typeof c.assistant?.name === "string" ? c.assistant.name.replace(/\s+/g, " ").trim().slice(0, ASSISTANT_NAME_MAX) : "";
  return n || "Ownward";
}
