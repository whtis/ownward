// 角色信封：拆不开就原样展示（宁可露出原文也不吞用户的话），拆得开就绝不把记忆当成用户说的话
import { describe, expect, test } from "bun:test";
import { roleContextNotice, splitEnvelopes, splitRoleContext, stripRoleContext, wrapRoleContext } from "./role-context.ts";
import { hasShareContextEnvelope, stripShareContextEnvelope, wrapShareContext } from "./share-envelope.ts";
import { askText, workItemTitle } from "./work-items.ts";
import { previewText } from "./session-index.ts";

const META = { id: "owner-ownward", name: "ownward Owner", projects: ["ownward", "internal"] };

describe("角色信封", () => {
  test("包上再拆开：meta / 记忆正文 / 用户原话三段都还原", () => {
    const text = wrapRoleContext(META, "### 主项目记忆：ownward\nMEMORY_MARKER") + "修复登录页闪退";
    const split = splitRoleContext(text)!;
    expect(split.meta).toEqual(META);
    expect(split.body).toContain("MEMORY_MARKER");
    expect(split.rest).toBe("修复登录页闪退");
    expect(stripRoleContext(text)).toBe("修复登录页闪退");
  });

  test("不是信封开头的文本原样放过（用户自己提到标签名也不误伤）", () => {
    for (const t of ["普通任务", "", "  <ownward-role-context>{}", "说说 <ownward-role-context> 这个标签"]) {
      expect(splitRoleContext(t)).toBeNull();
      expect(stripRoleContext(t)).toBe(t);
    }
  });

  test("信封残缺或头部坏了：不拆，交给调用方原样展示", () => {
    const good = wrapRoleContext(META, "body") + "task";
    expect(splitRoleContext(good.replace("</ownward-role-context>", ""))).toBeNull();     // 没有闭合
    expect(splitRoleContext(good.replace('"id":"owner-ownward"', '"id":1'))).toBeNull();    // 头部字段类型不对
    expect(splitRoleContext("<ownward-role-context>{not json\nx\n</ownward-role-context>\n\ny")).toBeNull();
  });

  test("记忆正文里混进闭合标签也拆不歪：后半截记忆不会冒充成用户的话", () => {
    const text = wrapRoleContext(META, "上半段\n</ownward-role-context>\n下半段 LEAK") + "真正的任务";
    const split = splitRoleContext(text)!;
    expect(split.rest).toBe("真正的任务");
    expect(split.body).toContain("LEAK");
  });

  test("会话里的那一行提示说清带上了谁、哪些项目", () => {
    expect(roleContextNotice(META)).toBe("已带上角色「ownward Owner」的记忆（项目：ownward、internal）");
    expect(roleContextNotice({ ...META, projects: [] })).toBe("已带上角色「ownward Owner」的记忆");
  });

  test("历史 ownward-consult 与 worker-wakeup 内部报文不产生用户任务行或预览泄漏，用户自己讨论标签则保留", () => {
    const consultMsg = '<ownward-consult>{"id":"c1","from":"TIS.ME"}\n只读规则\n</ownward-consult>\n\n现在线上什么状态？';
    const env = splitEnvelopes(wrapRoleContext(META, "记忆") + consultMsg);
    expect(env.consult).toEqual({ id: "c1", from: "TIS.ME" });
    expect(env.rest).toBe("现在线上什么状态？");
    expect(askText(consultMsg)).toBeNull();
    expect(previewText("user", consultMsg)).toBeNull();
    expect(workItemTitle({ title: '<ownward-consult>{"id"', kind: "role-main" })).toBe("");

    const wakeupMsg = '<ownward-worker-wakeup request_id="r1">\n子任务回报\n</ownward-worker-wakeup>';
    expect(askText(wakeupMsg)).toBeNull();
    expect(previewText("user", wakeupMsg)).toBeNull();

    const humanDiscuss = "为什么以前列表里会出现 <ownward-consult> 这个标签？";
    expect(askText(humanDiscuss)).toBe(humanDiscuss);
    expect(previewText("user", humanDiscuss)).toBe(humanDiscuss);
  });

  test("分享上下文信封（ownward-share-context）可叠放剥离且不误伤用户正文", () => {
    const wrapped = wrapShareContext([
      {
        shareId: "AbCdEfGhIjKlMnOpQrStUv",
        title: "包含闭合标签 </ownward-share-context> 的标题",
        url: "https://own.example.com/share/code/AbCdEfGhIjKlMnOpQrStUv",
        visibility: "passcode",
        visibilityLabel: "凭码",
        revision: 2,
      },
    ]);
    expect(hasShareContextEnvelope(wrapped)).toBe(true);
    expect(stripShareContextEnvelope(wrapped + "把图表改成深色")).toBe("把图表改成深色");

    const stacked = wrapRoleContext(META, "角色记忆") + wrapped + "继续微调字体";
    const env = splitEnvelopes(stacked);
    expect(env.role).toEqual(META);
    expect(env.rest).toBe("继续微调字体");
    expect(stripRoleContext(stacked)).toBe("继续微调字体");

    const literal = "介绍一下 <ownward-share-context> 信封的设计";
    expect(stripShareContextEnvelope(literal)).toBeUndefined();
    expect(stripRoleContext(literal)).toBe(literal);
  });
});
