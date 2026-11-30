import { describe, expect, test } from "bun:test";
import { formatAskToolBrief, isAgyAskFallbackText, normalizeAskCard, normalizeAskQuestions, parseAskOptionLabel } from "./ask-questions.ts";
import { reportFromCommand } from "./command-report.ts";

describe("ask-questions 结构化归一化与 agy 兜底文本识别", () => {
  test("parseAskOptionLabel 剥离 (Recommended) 前缀并标记 recommended", () => {
    expect(parseAskOptionLabel("(Recommended) 自动探测 + 一键设主力")).toEqual({
      label: "自动探测 + 一键设主力",
      recommended: true,
    });
    expect(parseAskOptionLabel("（recommended）保留旧入口")).toEqual({
      label: "保留旧入口",
      recommended: true,
    });
    expect(parseAskOptionLabel("仅做自动探测")).toEqual({
      label: "仅做自动探测",
      recommended: false,
    });
    expect(parseAskOptionLabel("(Recommended)")).toEqual({
      label: "(Recommended)",
      recommended: true,
    });
  });

  test("normalizeAskQuestions 兼容 agy 字符串数组与 Claude/ask_user 对象结构、单选/多选", () => {
    const agyRaw = {
      questions: [
        {
          question: "第 1 步对未安装的 CLI 工具，支持到哪一层？",
          options: [
            "(Recommended) 自动探测 + 一键设主力",
            "(Recommended) 第二个推荐在单选里会被降为普通项",
            "仅复制官方命令",
          ],
        },
        {
          question: "需要开启哪些连接器？",
          is_multi_select: true,
          options: ["(Recommended) 飞书", "(Recommended) GitHub", "Gmail"],
        },
      ],
    };
    const qs = normalizeAskQuestions(agyRaw)!;
    expect(qs).toHaveLength(2);
    expect(qs[0]).toEqual({
      id: "q1",
      question: "第 1 步对未安装的 CLI 工具，支持到哪一层？",
      options: [
        { label: "自动探测 + 一键设主力", description: "", recommended: true },
        { label: "第二个推荐在单选里会被降为普通项", description: "" },
        { label: "仅复制官方命令", description: "" },
      ],
    });
    expect(qs[1]).toEqual({
      id: "q2",
      question: "需要开启哪些连接器？",
      multiSelect: true,
      options: [
        { label: "飞书", description: "", recommended: true },
        { label: "GitHub", description: "", recommended: true },
        { label: "Gmail", description: "" },
      ],
    });

    const objRaw = {
      questions: [
        {
          id: "scope",
          header: "范围",
          question: "改动范围多大？",
          multiSelect: false,
          options: [
            { label: "(Recommended) 只改网页", description: "风险最小" },
            { label: "三端一起", description: "同步发版" },
          ],
        },
      ],
    };
    expect(normalizeAskQuestions(objRaw)).toEqual([
      {
        id: "scope",
        header: "范围",
        question: "改动范围多大？",
        options: [
          { label: "只改网页", description: "风险最小", recommended: true },
          { label: "三端一起", description: "同步发版" },
        ],
      },
    ]);

    expect(normalizeAskQuestions({ questions: [] })).toBeNull();
    expect(normalizeAskQuestions({ questions: [{ question: "空选项", options: [] }] })).toBeNull();
    expect(normalizeAskCard({ id: "c1", questions: objRaw.questions })?.id).toBe("c1");
    expect(formatAskToolBrief(qs, true)).toContain("第 1 步对未安装的 CLI 工具");
  });

  test("isAgyAskFallbackText 精准命中 agy 自动生成的 - [1] 列表，不误伤正常回复", () => {
    const rawInput = {
      questions: [
        {
          question: "皮肤体系重做希望走到哪一步？",
          options: [
            "(Recommended) 换成成套实色工作台主题 + 跟随系统明暗",
            "砍掉自定义图片壁纸功能",
          ],
        },
        {
          question: "「选引擎」的入口位置怎么留？",
          is_multi_select: true,
          options: [
            "(Recommended) 统一收敛到输入框底栏",
            "保留左侧栏底部入口",
          ],
        },
      ],
    };
    const echo = [
      "",
      "皮肤体系重做希望走到哪一步？",
      "- [1] (Recommended) 换成成套实色工作台主题 + 跟随系统明暗",
      "- [2] 砍掉自定义图片壁纸功能",
      "",
      "「选引擎」的入口位置怎么留？ (Select all that apply)",
      "- [1] (Recommended) 统一收敛到输入框底栏",
      "- [2] 保留左侧栏底部入口",
      "",
    ].join("\n");
    expect(isAgyAskFallbackText(echo, rawInput)).toBe(true);

    // 含真实模型补充段落时绝不误吞
    expect(isAgyAskFallbackText(`${echo}\n另外我已经先跑过了类型检查，全部通过。`, rawInput)).toBe(false);
    // 普通正文或无关列表不命中
    expect(isAgyAskFallbackText("好的，我们按方案一推进。", rawInput)).toBe(false);
    expect(isAgyAskFallbackText("- [1] 无关列表项", rawInput)).toBe(false);
  });

  test("reportFromCommand：正文后紧跟 AskUserQuestion 不误判为缺结论失败", () => {
    const t0 = "2026-11-30T02:28:00.000Z";
    const t1 = "2026-11-30T02:28:20.000Z";
    const r = reportFromCommand("completed", [
      { role: "assistant", text: "完整的 60 行架构方案正文", ts: "2026-11-30T02:28:15.000Z" },
      { role: "tool", name: "AskUserQuestion", text: "1. 选哪个？", ts: "2026-11-30T02:28:15.000Z" },
    ], t0, t1);
    expect(r).toEqual({ outcome: "done", report: "完整的 60 行架构方案正文" });

    // 纯提问无前文时同样返回提问摘要而非 NO_CONCLUSION
    const onlyAsk = reportFromCommand("completed", [
      { role: "tool", name: "AskUserQuestion", text: "1. 请选择部署环境", ts: "2026-11-30T02:28:15.000Z" },
    ], t0, t1);
    expect(onlyAsk).toEqual({ outcome: "done", report: "1. 请选择部署环境" });
  });
});
