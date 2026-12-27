// 仅接收已绑定的主助手机器人本人私聊。命令不下传到角色、插件或主助手，也不回发消息。
import { createHash } from "node:crypto";
import { cfg, log } from "../util.ts";
import { isRoomsLabEnabled } from "../labs.ts";
import { isAssistantMessage, messageText, postText, senderOpenId } from "../lark-assistant.ts";
import { resolveBotForEvent } from "../lark-bots.ts";

type Capture = (role: string, id: string, text: string) => void;
export async function handleWorkflowDraft(p: any, capture?: Capture): Promise<boolean> {
  if (p?.chat_type !== "p2p" || !["text", "post"].includes(p.message_type ?? "text")) return false;
  const said = p.message_type === "post" ? postText(p.content) : messageText(p.content);
  if (!said.startsWith("/需求草稿")) return false;
  const text = /^\/需求草稿\s+([\s\S]+)$/.exec(said)?.[1]?.trim();
  const bot = resolveBotForEvent(p);
  const role = cfg.assistant?.lark?.workflowDraftRoleId;
  const id = cfg.assistant?.lark?.workflowDraftBotId;
  if (!text || text.length > 10000 || !p.chat_id || !role || !id || !isRoomsLabEnabled() || cfg.prerelease?.enabled
    || !bot?.enabled || !bot.ownerOpenId || bot.ownerOpenId !== senderOpenId(p)
    || bot.target.kind !== "assistant" || bot.id !== id || !isAssistantMessage(p)
    || (p._profile && bot.profile !== p._profile) || (p._botId && bot.id !== p._botId)
    || (!p._botId && !p._profile && id !== "default")) {
    log("workflow: 飞书草稿未接收，请检查私聊身份、绑定、命令格式和协作室开关");
    return true;
  }
  const key = [bot.id, bot.appId ?? bot.profile, p.tenant_key ?? "", p.chat_id, p.message_id || p.id];
  const draftId = "lark-" + createHash("sha256").update(JSON.stringify(key)).digest("hex");
  if (capture) capture(role, draftId, text);
  else (await import("./runtime.ts")).workflows.captureLark(role, draftId, text);
  return true;
}
