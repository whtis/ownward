import { expect, test } from "bun:test";
import { cfg } from "../util.ts";
import { normalizeLarkPayload } from "../sources/lark.ts";
import { handleWorkflowDraft } from "./lark.ts";

test("仅匹配已绑定主助手本人私聊的草稿命令，租户隔离，禁用和预发布都不派发", async () => {
  const { labs, assistant, prerelease, connectors } = cfg;
  const owner = "ou_owner00000000";
  const bot = { id:"inbox", profile:"inbox", appId:"cli_example", enabled:true, target:{kind:"assistant"}, ownerOpenId:owner };
  const rows: string[][] = [];
  const capture = (...row: string[]) => { rows.push(row); };
  try {
    Object.assign(cfg, { labs:{rooms:true}, prerelease:{enabled:false}, assistant:{lark:{}}, connectors:{lark:{enabled:true,bots:[bot]}} });
    const msg = normalizeLarkPayload("im.message.receive_v1", {
      _botId:"inbox", _profile:"inbox", header:{tenant_key:"tenant1"},
      event:{sender:{sender_id:{open_id:owner}},message:{message_id:"om_01",chat_id:"oc_dm",chat_type:"p2p",
        message_type:"text",content:JSON.stringify({text:"/需求草稿 整理报告"})}},
    });
    expect(await handleWorkflowDraft(msg,capture)).toBe(true);
    cfg.assistant.lark = { workflowDraftRoleId:"owner-internal", workflowDraftBotId:"inbox" };
    for (const bad of [{sender_open_id:"other"},{chat_type:"group"},{_profile:"other"},{_botId:"other"},{content:"/需求草稿"},{chat_id:""}])
      await handleWorkflowDraft({...msg,...bad},capture);
    cfg.prerelease.enabled = true;
    await handleWorkflowDraft(msg,capture);
    cfg.prerelease.enabled = false;
    expect(await handleWorkflowDraft({...msg, content:"普通聊天"},capture)).toBe(false);
    expect(rows).toHaveLength(0);
    await handleWorkflowDraft(msg,capture);
    await handleWorkflowDraft(normalizeLarkPayload("im.message.receive_v1",msg),capture);
    await handleWorkflowDraft({...msg, tenant_key:"tenant2"},capture);
    expect(rows[0]).toEqual(["owner-internal",expect.stringMatching(/^lark-[a-f0-9]{64}$/),"整理报告"]);
    expect(rows[1]).toEqual(rows[0]);
    expect(rows[2][1]).not.toBe(rows[0][1]);
  } finally { Object.assign(cfg, { labs, assistant, prerelease, connectors }); }
});
