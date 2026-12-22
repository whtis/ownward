import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  consumePairingMessage,
  getBotPairing,
  listLarkCliProfiles,
  provisionLarkAppCredentials,
  readLarkCliUserOpenIds,
  resetPairingsForTest,
  resolveAssistantLarkBot,
  resolveBotForEvent,
  resolveBotForTask,
  resolveRoleLarkBot,
  startBotPairing,
  useLarkBotsRunForTest,
  validateLarkBotBindings,
  type LarkBotBinding,
} from "./lark-bots.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  useLarkBotsRunForTest(null);
  resetPairingsForTest();
  while (cleanups.length) cleanups.pop()!();
});

describe("validateLarkBotBindings", () => {
  test("接受合法的多机器人配置（主助手 + 角色），拒绝密钥字段、重复 profile / target 与非法 open_id", () => {
    const valid: LarkBotBinding[] = [
      { id: "tisme", profile: "Tis.AI分身", appId: "cli_a950aaaa17b99cba", label: "Tis.AI分身", target: { kind: "assistant" }, ownerOpenId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5", enabled: true },
      { id: "role-ops", profile: "运营Agent", appId: "cli_aa6b7f9be4b91d24", label: "运营", target: { kind: "role", roleId: "ops-lead" }, ownerOpenId: "ou_1234567890abcdef", enabled: true },
    ];
    const ok = validateLarkBotBindings(valid);
    expect(ok.ok).toBe(true);

    // 严禁把 appSecret 塞进 config.json
    const withSecret = validateLarkBotBindings([{ ...valid[0], appSecret: "sec_plain" }]);
    expect(withSecret.ok).toBe(false);
    expect("issues" in withSecret && withSecret.issues.some((i) => i.message.includes("App Secret"))).toBe(true);

    // 重复 profile / 重复 target
    const dupProfile = validateLarkBotBindings([valid[0], { ...valid[1], profile: "Tis.AI分身" }]);
    expect(dupProfile.ok).toBe(false);
    const dupTarget = validateLarkBotBindings([valid[0], { ...valid[1], target: { kind: "assistant" } }]);
    expect(dupTarget.ok).toBe(false);

    // 启用但无 ownerOpenId 必须 fail-closed
    const noOwner = validateLarkBotBindings([{ ...valid[0], ownerOpenId: "", enabled: true }]);
    expect(noOwner.ok).toBe(false);
    const disabledNoOwner = validateLarkBotBindings([{ ...valid[0], ownerOpenId: "", enabled: false }]);
    expect(disabledNoOwner.ok).toBe(true);
  });
});

describe("多机器人解析与任务回退", () => {
  const bots: LarkBotBinding[] = [
    { id: "tisme", profile: "Tis.AI分身", target: { kind: "assistant" }, ownerOpenId: "ou_owner_main_111", enabled: true },
    { id: "role-dev", profile: "研发Bot", target: { kind: "role", roleId: "owner-internal" }, ownerOpenId: "ou_owner_dev_222", enabled: true },
    { id: "role-off", profile: "停用Bot", target: { kind: "role", roleId: "owner-off" }, ownerOpenId: "ou_owner_off_333", enabled: false },
  ];
  const conf = { notify: { larkUserId: "ou_legacy_000" }, connectors: { lark: { bots } } };

  test("按任务优先选角色绑定机器人，未绑定或已停用时回退主助手机器人", () => {
    expect(resolveRoleLarkBot("owner-internal", conf)?.id).toBe("role-dev");
    expect(resolveRoleLarkBot("owner-off", conf)).toBeNull();
    expect(resolveBotForTask("t-dev", conf, () => "owner-internal")?.profile).toBe("研发Bot");
    expect(resolveBotForTask("t-other", conf, () => "owner-other")?.profile).toBe("Tis.AI分身");
    expect(resolveBotForTask("t-off", conf, () => "owner-off")?.profile).toBe("Tis.AI分身");
  });

  test("未配置 bots 时兼容旧 notify.larkUserId；显式停用主助手绑定时不回退", () => {
    expect(resolveAssistantLarkBot({ notify: { larkUserId: "ou_legacy_000" }, connectors: { lark: { bots: [] } } })).toMatchObject({
      id: "default",
      profile: "",
      ownerOpenId: "ou_legacy_000",
    });
    const disabledMain = {
      notify: { larkUserId: "ou_legacy_000" },
      connectors: { lark: { bots: [{ ...bots[0], enabled: false }] } },
    };
    expect(resolveAssistantLarkBot(disabledMain)).toBeNull();
  });

  test("入站事件按 _botId / _profile 精确解析归属机器人与独立 ownerOpenId", () => {
    expect(resolveBotForEvent({ _botId: "role-dev", _profile: "研发Bot" }, conf)?.ownerOpenId).toBe("ou_owner_dev_222");
    expect(resolveBotForEvent({ _profile: "Tis.AI分身" }, conf)?.ownerOpenId).toBe("ou_owner_main_111");
    expect(resolveBotForEvent({}, conf)?.id).toBe("tisme");
  });
});

describe("lark-cli profiles 与 App ID / App Secret 安全写入", () => {
  test("listLarkCliProfiles 只返回非敏感元数据并按 appId 补全 per-app ownerOpenId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-lark-cfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      apps: [
        {
          appId: "cli_a950aaaa17b99cba",
          appSecret: "TOP_SECRET_MUST_NOT_LEAK",
          users: [
            { userOpenId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5", userName: "Tis", accessToken: "tok_secret" },
          ],
        },
      ],
    }));
    const openIds = readLarkCliUserOpenIds(cfgPath);
    expect(openIds.get("cli_a950aaaa17b99cba")).toEqual({ openId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5", userName: "Tis" });

    useLarkBotsRunForTest(async () => ({
      code: 0,
      stdout: JSON.stringify([{ name: "Tis.AI分身", appId: "cli_a950aaaa17b99cba", brand: "feishu", active: true, user: "Tis", tokenStatus: "valid" }]),
      stderr: "",
    }));
    const res = await listLarkCliProfiles({ larkConfigPath: cfgPath });
    expect(res.cliInstalled).toBe(true);
    expect(res.profiles).toEqual([{
      name: "Tis.AI分身",
      appId: "cli_a950aaaa17b99cba",
      brand: "feishu",
      active: true,
      user: "Tis",
      tokenStatus: "valid",
      ownerOpenId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5",
    }]);
    expect(JSON.stringify(res)).not.toContain("TOP_SECRET");
    expect(JSON.stringify(res)).not.toContain("tok_secret");
  });

  test("provisionLarkAppCredentials 通过 stdin 传入 App Secret（不进 argv），新增 profile 不切换 active", async () => {
    const calls: { cmd: string[]; input?: string }[] = [];
    useLarkBotsRunForTest(async (cmd, opts) => {
      calls.push({ cmd, input: opts?.input });
      if (cmd[1] === "profile" && cmd[2] === "list") {
        return { code: 0, stdout: JSON.stringify([{ name: "Tis.AI分身", appId: "cli_a950aaaa17b99cba", brand: "feishu", active: true }]), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    });

    const added = await provisionLarkAppCredentials({
      appId: "cli_newbot12345678",
      appSecret: "super-secret-value-xyz",
      brand: "feishu",
      profileName: "研发助手",
    });
    expect(added).toEqual({ ok: true, profile: "研发助手", appId: "cli_newbot12345678", brand: "feishu", updated: false });
    const addCall = calls.find((c) => c.cmd[1] === "profile" && c.cmd[2] === "add")!;
    expect(addCall.cmd).toContain("--app-secret-stdin");
    expect(addCall.cmd).not.toContain("--use");
    expect(addCall.cmd.join(" ")).not.toContain("super-secret-value-xyz");
    expect(addCall.input).toBe("super-secret-value-xyz\n");
  });

  test("1 键配对码：收到本人私聊命中一次性验证码后自动捕获该应用的 ownerOpenId 并回复确认", () => {
    const replies: string[][] = [];
    useLarkBotsRunForTest(async (cmd) => { replies.push(cmd); return { code: 0, stdout: "{}", stderr: "" }; });
    const s = startBotPairing("研发Bot", "ownward Owner", { spawnListener: false });
    expect(s.status).toBe("waiting");
    expect(s.code).toMatch(/^OWN-[A-Z0-9]{6}$/);

    // 群消息、错 profile、错验证码都不命中
    expect(consumePairingMessage({ chat_type: "group", content: JSON.stringify({ text: s.code }), sender_open_id: "ou_me_12345678" }, "研发Bot")).toBe(false);
    expect(consumePairingMessage({ chat_type: "p2p", content: JSON.stringify({ text: s.code }), sender_open_id: "ou_me_12345678" }, "另一个Bot")).toBe(false);
    expect(consumePairingMessage({ chat_type: "p2p", content: JSON.stringify({ text: "hello" }), sender_open_id: "ou_me_12345678" }, "研发Bot")).toBe(false);

    // 命中验证码
    expect(consumePairingMessage({
      chat_type: "p2p",
      chat_id: "oc_pair1",
      message_id: "om_pair1",
      content: JSON.stringify({ text: `  ${s.code.toLowerCase()}  ` }),
      sender_open_id: "ou_me_12345678",
    }, "研发Bot")).toBe(true);
    expect(getBotPairing(s.pairId)).toMatchObject({ status: "matched", ownerOpenId: "ou_me_12345678" });
    expect(replies[0]).toContain("--profile");
    expect(replies[0]).toContain("研发Bot");
  });
});
