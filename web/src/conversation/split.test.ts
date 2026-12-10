// 前端的会话折叠 / 分段规则测试。**这张预期表是 web 那一列**（SELF.md 规则 12：三端各一份实现，就必须用同一张预期表）——
// 安卓 FeedTest.kt、iOS SplitTests.swift 逐条对它；任何一端改了规则另外两端就会挂。
// 最早由 V2 的 src/web-feed.test.ts（测旧 web/feed.js，V3 删）机械搬来，旧端那列已随旧 web 删掉。
import { describe, expect, test } from "bun:test";
import { countToolGroup, feedWindow, foldToolRuns, isToolError, partitionErrorGroup, toolRunSubtitle } from "./fold.ts";
import { formatVerifySummary, matchSegmentTurnEnd, segmentAlert, segmentDurationMs, segmentEdits, segmentEditsDetail, segmentSummary, segmentVerifications, splitConversation, splitMainForProc } from "./split.ts";

const tool = (name: string, text = "") => ({ role: "tool", name, text });
const user = (text: string) => ({ role: "user", text });
const assistant = (text: string) => ({ role: "assistant", text });
const image = () => ({ role: "tool", name: "image", text: "🖼 图片 ×1" });

/** 逐项展开还原成原来的消息序列——折叠不能丢消息也不能改顺序 */
const flatten = (feed: any[]) => feed.flatMap((it) => (it.msgs ? it.msgs : [it.msg]));

describe("foldToolRuns", () => {
  test("连续工具调用折成一组，非工具消息原样保留", () => {
    const msgs = [
      user("开工"),
      tool("Edit", "src/a.ts"), tool("Bash", "bun test"), tool("Read", "src/b.ts"), tool("Edit", "src/c.ts"),
      assistant("做完了"),
    ];
    const feed = foldToolRuns(msgs);
    expect(feed.length).toBe(3);
    expect(feed[0].msg).toBe(msgs[0]);
    expect(feed[1].msgs.length).toBe(4);
    expect(feed[2].msg).toBe(msgs[5]);
    expect(flatten(feed)).toEqual(msgs);
  });

  test("不到 minRun 条不折——两行本来就不碍事，折起来反而多一次点击", () => {
    const msgs = [user("嗨"), tool("Bash", "git status"), tool("Read", "a.ts"), assistant("好")];
    const feed = foldToolRuns(msgs);
    expect(feed.some((it) => it.msgs)).toBe(false);
    expect(feed.length).toBe(4);
    expect(flatten(feed)).toEqual(msgs);
  });

  test("图片行与提问卡断开一段执行，且顺序原样不动", () => {
    const msgs = [
      tool("Read", "1"), tool("Read", "2"), tool("Read", "3"),
      image(),
      tool("Edit", "4"), tool("Edit", "5"), tool("Edit", "6"),
      tool("AskUserQuestion", "选哪个？"),
      tool("Bash", "7"), tool("Bash", "8"), tool("Bash", "9"),
    ];
    const feed = foldToolRuns(msgs);
    expect(feed.length).toBe(5);
    expect(feed[0].msgs.length).toBe(3);
    expect(feed[1].msg.name).toBe("image");
    expect(feed[2].msgs.length).toBe(3);
    expect(feed[3].msg.name).toBe("AskUserQuestion");
    expect(feed[4].msgs.length).toBe(3);
    expect(flatten(feed)).toEqual(msgs); // 图片与提问卡没有被挪到组后面
  });

  test("index 唯一且递增——重复 key 会让展开态串到别人身上", () => {
    const msgs = [
      user("a"),
      tool("Bash", "1"), tool("Bash", "2"),                 // 短跑：拆成两条单项，index 不能撞
      assistant("b"),
      tool("Edit", "3"), tool("Edit", "4"), tool("Edit", "5"),
      image(),
      tool("Read", "6"),
      user("c"),
    ];
    const keys = foldToolRuns(msgs).map((it) => it.index);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort((a, b) => a - b)).toEqual(keys);
    expect(flatten(foldToolRuns(msgs))).toEqual(msgs);
  });

  test("组的 index 是起点——尾部那组变长时 key 不变", () => {
    const head = [user("开工"), tool("Edit", "1"), tool("Edit", "2"), tool("Edit", "3")];
    const grown = [...head, tool("Edit", "4"), tool("Bash", "5")];
    expect(foldToolRuns(grown).map((it) => it.index)).toEqual(foldToolRuns(head).map((it) => it.index));
  });

  test("空列表不炸", () => {
    expect(foldToolRuns([])).toEqual([]);
    expect(toolRunSubtitle([], true)).toBe("");
  });
});

describe("toolRunSubtitle", () => {
  test("跑完看类型汇总（按次数降序），还在跑看当前这条", () => {
    const msgs = [
      tool("Edit", "a"), tool("Edit", "b"), tool("Bash", "bun test"),
      tool("⚠️ 出错", "boom"), tool("Read", "c"),
    ];
    // 出错不混进类型汇总——它单独在标题上标红计数
    expect(toolRunSubtitle(msgs, false)).toBe("Edit ×2 · Bash · Read");
    // 还在跑：显示最后一条，且只取首行（工具输出可能是多行的）
    expect(toolRunSubtitle([tool("Bash", "bun test\n3 pass")], true)).toBe("Bash bun test");
  });

  // 与 FeedTest.kt 同名用例配对：Kotlin 的 ?: 只挡 null，JS 的 || 连空串一起挡，不显式钉住就会漂
  test("空工具名当 tool——两端口径必须一致", () => {
    expect(toolRunSubtitle([tool("", "做点什么")], true).split(" ")[0]).toBe("tool");
    expect(toolRunSubtitle([tool(""), tool("")], false)).toBe("tool ×2");
  });

  test("超过 3 类会带省略号，不把标题撑爆", () => {
    const msgs = [tool("Edit"), tool("Bash"), tool("Read"), tool("Grep")];
    expect(toolRunSubtitle(msgs, false).endsWith(" …")).toBe(true);
  });
});

describe("isToolError", () => {
  test("认得出失败的工具行——折叠可以省过程，不能把失败一起藏了", () => {
    expect(isToolError(tool("⚠️ 出错", "boom"))).toBe(true);
    expect(isToolError(tool("⛔ 已拒绝", "denied"))).toBe(true);
    expect(isToolError(tool("Edit", "a.ts"))).toBe(false);
    expect(isToolError({ role: "tool", name: "⚠️ Bash", outcome: "error" })).toBe(true);
    expect(isToolError({ role: "tool", name: "⚠️ apply_edits", outcome: "partial" })).toBe(true);
    expect(isToolError({ role: "tool", name: "⛔ Write", outcome: "denied" })).toBe(true);
    expect(isToolError({ role: "tool", name: "$", outcome: "ok" })).toBe(false);
    expect(isToolError({ role: "tool", name: "$", outcome: "unknown" })).toBe(false);
  });

  test("countToolGroup 与 partitionErrorGroup：按 callId 去重计数；失败组原序折叠非错记录、原位露出错误行", () => {
    const withIds = [
      { role: "tool", name: "Bash", callId: "c1", text: "bun test" },
      { role: "tool", name: "↳ Bash", callId: "c1", outcome: "ok" as const, text: "pass" },
      { role: "tool", name: "验证", callId: "c1", text: "bun test" },
      { role: "tool", name: "Read", callId: "c2", text: "a.ts" },
    ];
    expect(countToolGroup(withIds)).toEqual({ count: 2, hasCallIds: true });
    expect(countToolGroup([tool("Read"), tool("Edit")])).toEqual({ count: 2, hasCallIds: false });

    const mixed = [
      tool("Read", "1"), tool("Read", "2"), tool("Read", "3"), tool("Read", "4"),
      { role: "tool", name: "⚠️ Read", outcome: "error" as const, text: "ENOENT" },
      tool("Bash", "5"), tool("Bash", "6"), tool("Bash", "7"),
    ];
    const chunks = partitionErrorGroup(mixed);
    expect(chunks.map((c) => c.kind === "collapsed" ? `${c.position}:${c.msgs.length}` : `err:${c.offset}`)).toEqual(["before:4", "err:4", "after:3"]);
    // 展开还原不丢条、不重排顺序（规则 12）
    expect(chunks.flatMap((c) => c.kind === "collapsed" ? c.msgs : [c.msg])).toEqual(mixed);
  });
});

describe("feedWindow", () => {
  test("只留最后 limit 项，组整体保留、index 不变（展开态 key 稳定）", () => {
    const msgs = [user("a"), tool("Bash"), tool("Bash"), tool("Bash"), assistant("b"), user("c"), assistant("d")];
    const feed = foldToolRuns(msgs);
    const { hidden, items } = feedWindow(feed, 3);
    expect(hidden).toBe(feed.length - 3);
    expect(items).toEqual(feed.slice(-3));
    expect(items.map((it) => it.index)).toEqual([4, 5, 6]);
    expect(flatten(feedWindow(feed, 4).items)[0]).toEqual(tool("Bash"));   // 窗口起点落在组上就整组带上
  });

  test("没超限或 limit 非法就全铺", () => {
    const feed = foldToolRuns([user("a"), assistant("b")]);
    expect(feedWindow(feed, 5)).toEqual({ hidden: 0, items: feed });
    expect(feedWindow(feed, 0)).toEqual({ hidden: 0, items: feed });
  });
});

// ── 主对话 / 过程分层（桌面端改版一期）：规则表在 docs/design/wechat-desktop/PLAN.md ──
// 这是 web 独有的呈现层（移动端还在主流里折叠），所以不在安卓 FeedTest.kt 的共享预期表里；
// 移动端跟进抽屉分层时，把下面这张表搬过去当共享预期。
describe("splitConversation", () => {
  const thinking = (text = "想一想") => ({ role: "thinking", text });
  const sys = (text: string, name?: string) => ({ role: "system", text, ...(name ? { name } : {}) });
  /** 两条不变量：每个下标恰好一次；main / process 各自有序 */
  const invariant = (msgs: any[], segs: any[]) => {
    const all = segs.flatMap((s) => [...s.main, ...s.process]).sort((a, b) => a - b);
    expect(all).toEqual(msgs.map((_, i) => i));
    for (const s of segs) {
      expect([...s.main].sort((a, b) => a - b)).toEqual(s.main);
      expect([...s.process].sort((a, b) => a - b)).toEqual(s.process);
    }
  };

  test("主会话的任务结论和目录变脏留在主对话，不进抽屉、不计出错", () => {
    const [seg] = splitConversation([{ role: "user", text: "改" }, { role: "assistant", text: "开了" }, { role: "system", name: "role-report", text: "做完了" }, { role: "system", name: "role-dirty", text: "脏了" }]);
    expect(seg.main).toEqual([0, 1, 2, 3]);
    expect(seg.errors).toBe(0);
  });
  test("纯问答：一段，全在主对话", () => {
    const msgs = [user("几点了"), assistant("三点")];
    const segs = splitConversation(msgs);
    expect(segs).toEqual([{ start: 0, main: [0, 1], process: [], tools: 0, toolCalls: 0, hasCallIds: false, thinking: 0, errors: 0, systemErrors: 0, toolErrors: 0, running: false }]);
  });

  test("干活的一段：旁白、工具、思考进过程，最后的回复进主对话", () => {
    const msgs = [user("改一下"), assistant("我先看看"), tool("Read", "a.ts"), thinking(), tool("Edit", "a.ts"), assistant("改好了")];
    const segs = splitConversation(msgs);
    expect(segs.length).toBe(1);
    expect(segs[0].main).toEqual([0, 5]);
    expect(segs[0].process).toEqual([1, 2, 3, 4]);
    expect([segs[0].tools, segs[0].thinking, segs[0].errors]).toEqual([2, 1, 0]);
    invariant(msgs, segs);
  });

  test("还在跑的一段：回复先不认结论，全进过程；跑完才落到主对话", () => {
    const msgs = [user("改一下"), tool("Read", "a.ts"), assistant("看完了，接下来改")];
    const live = splitConversation(msgs, true);
    expect(live[0].running).toBe(true);
    expect(live[0].main).toEqual([0]);
    expect(live[0].process).toEqual([1, 2]);
    invariant(msgs, live);
    const done = splitConversation(msgs, false);
    expect(done[0].main).toEqual([0, 2]);
    expect(done[0].running).toBe(false);
  });

  test("只有最后一段受 running 影响，前面的段结论照常留在主对话", () => {
    const msgs = [user("一"), tool("Read"), assistant("一好了"), user("二"), tool("Read")];
    const segs = splitConversation(msgs, true);
    expect(segs.map((s) => s.main)).toEqual([[0, 2], [3]]);
    expect(segs.map((s) => s.running)).toEqual([false, true]);
    invariant(msgs, segs);
  });

  test("真错误留在主对话并计数；工具报错进过程但计数（失败不许折没）", () => {
    const msgs = [user("跑测试"), tool("⚠️ 出错", "exit 1"), sys("⚠️ 撞到限流：5h 窗口用完", "error"), sys("⚠️ Codex 警告（本轮照常继续）：x", "warning")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 2, 3]);
    expect(segs[0].process).toEqual([1]);
    expect(segs[0].errors).toBe(2);   // 工具报错 + 系统错误；警告不算失败
    invariant(msgs, segs);
  });

  test("截图是内容不是过程：image 工具行留在主对话，也不算步数", () => {
    const msgs = [user("截个图"), tool("Bash", "screencapture"), image(), assistant("截好了")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 2, 3]);
    expect(segs[0].tools).toBe(1);
    invariant(msgs, segs);
  });

  test("结构化提问是内容且为分界：提问前的正式方案正文与 AskUserQuestion 一起留在主对话，早先旁白与后台工具仍进过程", () => {
    const msgs = [user("出个方案"), assistant("我先读一下代码"), tool("Read", "src/a.ts"), assistant("完整 60 行正式方案正文"), tool("AskUserQuestion", "1. 选哪个？")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 3, 4]);
    expect(segs[0].process).toEqual([1, 2]);
    expect(segs[0].tools).toBe(1);
    invariant(msgs, segs);
  });

  test("首句之前的系统消息（角色记忆）并进第一段的过程，不单独成段", () => {
    const msgs = [sys("已带上「ownward Owner」的记忆", "role"), user("开工"), assistant("好")];
    const segs = splitConversation(msgs);
    expect(segs.length).toBe(1);
    expect(segs[0].main).toEqual([1, 2]);
    expect(segs[0].process).toEqual([0]);
  });

  test("连发几句还没人回：同一段", () => {
    const msgs = [user("一"), user("二"), assistant("收到")];
    expect(splitConversation(msgs).map((s) => s.main)).toEqual([[0, 1, 2]]);
  });

  test("后台任务汇报是分界：汇报前那句结论不会因为汇报后又干活被算成旁白", () => {
    const msgs = [user("跑起来"), tool("Bash", "nohup"), assistant("已在后台跑"), sys("⚠️ 后台任务 b1 → completed：ok", "error"), tool("Read", "out.log"), assistant("跑完了，结果正常")];
    const segs = splitConversation(msgs);
    // 汇报本身（completed）进过程；关键是汇报前那句「已在后台跑」仍然算这一段的输出
    expect(segs[0].main).toEqual([0, 2, 5]);
    expect(segs[0].process).toEqual([1, 3, 4]);
    invariant(msgs, segs);
  });

  test("后台任务跑完的通知进过程、不计出错；失败的照旧留在主对话", () => {
    const msgs = [user("跑"), tool("Bash", "verify"), sys("⚠️ 后台任务 b1 → completed：Run full verify", "error"), sys("⚠️ 上一轮的后台任务 b2 → failed：smoke", "error"), assistant("verify 过了，smoke 挂了")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 3, 4]);
    expect(segs[0].process).toEqual([1, 2]);
    expect(segs[0].errors).toBe(1);
    invariant(msgs, segs);
  });

  test("name=background 的后台任务通知（含 → failed）进过程、不计出错，仍是分界；上一轮遗留的是 warning，留主对话不计出错", () => {
    const msgs = [user("跑"), tool("Bash", "nohup"), assistant("已在后台跑"), sys("后台任务 b1 → failed：Run new PG tests", "background"), tool("Read", "out.log"), assistant("测试挂了，在修"), sys("⚠️ 上一轮的后台任务 b2 → stopped：x", "warning")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 2, 5, 6]);
    expect(segs[0].process).toEqual([1, 3, 4]);
    expect(segs[0].errors).toBe(0);
    invariant(msgs, segs);
  });

  test("压缩进度这类过程消息进抽屉；换引擎 / 分叉 / 自动压缩是分隔线，留在主对话且不拉长业务轮用时", () => {
    const msgs = [
      { role: "user", text: "继续", ts: "2026-12-08T02:52:44.000Z" },
      { role: "system", text: "⏳ 正在压缩上下文（/compact）…", ts: "2026-12-08T02:53:00.000Z" },
      { role: "system", name: "handoff", text: "已切换引擎", ts: "2026-12-08T02:54:00.000Z" },
      { role: "system", name: "fork", text: "已从原会话分叉", ts: "2026-12-08T02:55:00.000Z" },
      { role: "assistant", text: "好了", ts: "2026-12-08T03:00:44.000Z" },
      { role: "system", name: "compact", text: "系统已自动压缩上下文", ts: "2026-12-08T05:00:44.000Z" },
    ];
    const segs = splitConversation(msgs);
    expect(segs).toHaveLength(1);
    expect(segs[0].main).toEqual([0, 2, 3, 4, 5]);
    expect(segs[0].process).toEqual([1]);
    expect(segs[0].errors).toBe(0);
    // 2 小时后后台触发的自动压缩分隔线不把业务轮用时从 8 分钟拉长到 2 小时
    expect(segmentSummary(segs[0], msgs).durationMs).toBe(8 * 60_000);
    invariant(msgs, segs);
  });

  test("legacy 会话的失败不带 name：按文本认出来，留在主对话并计数（规则 9）", () => {
    const msgs = [user("跑"), tool("Bash"), sys("本轮失败: {\"message\":\"overloaded\"}"), sys("进程退出 (code 1)"), sys("codex 进程退出 (code 137)"),
      sys("⚠️ 进程已退出，挂起的审批随会话中断已失效"), sys("⌛ 审批挂起超 6 小时，兜底拒绝"), sys("✅ 上下文已压缩"), sys("⛔ 已拒绝", "decision")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 2, 3, 4, 5, 6]);
    expect(segs[0].process).toEqual([1, 7, 8]);   // 带 name 的（decision）按 name 走，不按 ⛔ 猜
    expect(segs[0].errors).toBe(5);
    invariant(msgs, segs);
  });

  test("警告不是分界：警告前的旁白后面还有工具调用，照样是旁白", () => {
    const msgs = [user("改"), assistant("先看看"), sys("⚠️ Codex 警告（本轮照常继续）：x", "warning"), tool("Read"), assistant("改好了")];
    const segs = splitConversation(msgs);
    expect(segs[0].main).toEqual([0, 2, 4]);
    expect(segs[0].process).toEqual([1, 3]);
  });

  test("停下来等人（待批准 / 等后台汇报）：agent 刚说的那句留在主对话", () => {
    const msgs = [user("跑全量"), tool("Bash", "verify &"), assistant("在后台跑，跑完我汇报"), sys("⏳ 还有 1 个后台任务在跑，跑完会自动汇报")];
    const busy = splitConversation(msgs, true, false);
    expect(busy[0].main).toEqual([0]);
    const paused = splitConversation(msgs, true, true);
    expect(paused[0].main).toEqual([0, 2]);
    expect(paused[0].process).toEqual([1, 3]);
    expect(paused[0].running).toBe(true);
    invariant(msgs, paused);
  });

  test("随机序列也守住不变量", () => {
    const pool = [() => user("u"), () => assistant("a"), () => tool("Read"), () => tool("⚠️ 出错"), image, () => thinking(), () => sys("s"), () => sys("e", "error"),
      () => sys("w", "warning"), () => sys("进程退出 (code 1)"), () => sys("h", "handoff"), () => sys("⚠️ 后台任务 b → completed：ok", "error")];
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let n = 0; n < 200; n++) {
      const msgs = Array.from({ length: Math.floor(rnd() * 30) }, () => pool[Math.floor(rnd() * pool.length)]());
      for (const running of [false, true]) for (const paused of [false, true]) invariant(msgs, splitConversation(msgs, running, paused));
    }
  });

  test("空列表：没有段", () => {
    expect(splitConversation([])).toEqual([]);
    expect(splitConversation(undefined)).toEqual([]);
  });

  test("交付回执（delivery-receipt）留在主对话且作分界，不拉长轮次用时，尾随回执排在过程入口后", () => {
    const msgs = [
      { role: "user", text: "修弹窗", ts: "2026-12-07T08:00:00.000Z" },
      { role: "tool", name: "Edit", text: "a.tsx", ts: "2026-12-07T08:00:30.000Z" },
      { role: "assistant", text: "请在请求坞点选交付", ts: "2026-12-07T08:01:00.000Z" },
      { role: "system", name: "delivery-receipt", text: "已上线生产", ts: "2026-12-07T11:30:00.000Z" },
    ];
    const segs = splitConversation(msgs);
    invariant(msgs, segs);
    expect(segs.length).toBe(1);
    expect(segs[0].main).toEqual([0, 2, 3]);
    expect(segs[0].errors).toBe(0);
    // 3.5 小时后才点请求坞，不得把这一轮 AI 用时拉长到 3.5 小时
    expect(segmentDurationMs(segs[0], msgs)).toBe(60_000);
    expect(splitMainForProc(segs[0].main, msgs)).toEqual({ beforeProc: [0, 2], afterProc: [3] });
  });
});


describe("segmentEdits", () => {
  test("Claude 的 Edit / Write 与 Codex 的「✎ 文件」都认；去重、按首次出现排序；出错的那次不算", () => {
    const msgs = [user("改"), tool("Read", "src/a.ts"), tool("Edit", "src/a.ts"), tool("Write", "src/b.ts"), tool("Edit", "src/a.ts"),
      tool("⚠️ 出错", "src/c.ts"), tool("✎ 文件", "update src/c.ts\nadd docs/x.md"), tool("✎ 文件", '{"type":"file_change"}'), assistant("好了")];
    const [seg] = splitConversation(msgs);
    expect(segmentEdits(msgs, seg)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "docs/x.md"]);
  });
  test("没改文件的段：空", () => {
    const msgs = [user("看看"), tool("Read", "a.ts"), tool("Bash", "ls"), assistant("看完了")];
    expect(segmentEdits(msgs, splitConversation(msgs)[0])).toEqual([]);
    expect(segmentEdits(msgs, undefined)).toEqual([]);
  });
});


describe("segmentVerifications", () => {
  const ver = (label: string, ok: boolean | null, scope?: string) => ({ role: "tool", name: "验证", text: label, verify: { label, ok, trust: ok === null ? "none" : "exit", ...(scope ? { scope } : {}) } });
  test("同一条命令只留最后一次结论（挪到最后）；看不出的如实是 null；没有 verify 字段的工具行不算", () => {
    const msgs = [user("改"), ver("bun test", false), tool("Edit", "a.ts"), ver("tsc --noEmit", true), ver("bun test", true), ver("verify.sh", null), tool("Bash", "bun test"), assistant("好了")];
    expect(segmentVerifications(msgs, splitConversation(msgs)[0])).toEqual([
      { label: "tsc --noEmit", scope: "tsc --noEmit", ok: true }, { label: "bun test", scope: "bun test", ok: true }, { label: "verify.sh", scope: "verify.sh", ok: null },
    ]);
  });
  test("全量挂了、再只跑一个文件过了：是两条，后者不能盖掉前者", () => {
    const msgs = [user("改"), ver("bun test", false, "bun test"), ver("bun test", true, "bun test src/a.test.ts"), assistant("好了")];
    expect(segmentVerifications(msgs, splitConversation(msgs)[0])).toEqual([
      { label: "bun test", scope: "bun test", ok: false }, { label: "bun test", scope: "bun test src/a.test.ts", ok: true },
    ]);
  });
  test("没跑验证：空", () => {
    const msgs = [user("看"), tool("Read", "a"), assistant("看完")];
    expect(segmentVerifications(msgs, splitConversation(msgs)[0])).toEqual([]);
  });
});

describe("P0/P1 结构化调用计数、文件归因、顶栏状态与验证摘要（三端共享表）", () => {
  test("callId 去重计数：调用 + 回包 + 验证 = 1 次调用；失败 Edit 不算改文件；apply_edits 部分成功仅计 Applied 路径", () => {
    const msgs = [
      { role: "user", text: "修复", ts: "2026-12-09T02:35:00.000Z" },
      { role: "tool", name: "Edit", toolName: "Edit", callId: "e-fail", text: "src/bad.ts", ts: "2026-12-09T02:35:05.000Z" },
      { role: "tool", name: "⚠️ Edit", toolName: "Edit", callId: "e-fail", outcome: "error" as const, text: "not found", ts: "2026-12-09T02:35:06.000Z" },
      { role: "tool", name: "mcp_agy-fast_fast_apply_edits", toolName: "mcp_agy-fast_fast_apply_edits", callId: "ae-1", text: "apply", ts: "2026-12-09T02:35:10.000Z" },
      { role: "tool", name: "⚠️ mcp_agy-fast_fast_apply_edits", toolName: "mcp_agy-fast_fast_apply_edits", callId: "ae-1", outcome: "partial" as const, editedPaths: ["src/a.ts", "src/b.ts"], text: "Partial edit applied", ts: "2026-12-09T02:35:11.000Z" },
      { role: "tool", name: "Bash", toolName: "Bash", callId: "v-1", text: "./verify.sh", ts: "2026-12-09T02:35:15.000Z" },
      { role: "tool", name: "↳ Bash", toolName: "Bash", callId: "v-1", outcome: "ok" as const, text: "6/6 pass", ts: "2026-12-09T02:35:20.000Z" },
      { role: "tool", name: "验证", callId: "v-1", text: "./verify.sh", verify: { label: "verify.sh", scope: "./verify.sh", ok: true, trust: "exit" }, ts: "2026-12-09T02:35:20.000Z" },
      { role: "assistant", text: "全部完成", ts: "2026-12-09T02:35:25.000Z" },
    ];
    const [seg] = splitConversation(msgs);
    expect(seg.hasCallIds).toBe(true);
    expect(seg.toolCalls).toBe(3);     // e-fail + ae-1 + v-1，不再被回包/验证翻倍
    expect(seg.tools).toBe(7);         // 原始工具记录数保持 7
    expect(seg.toolErrors).toBe(2);    // e-fail + ae-1
    expect(seg.systemErrors).toBe(0);
    expect(segmentEditsDetail(msgs, seg)).toEqual({ paths: ["src/a.ts", "src/b.ts"], proven: true });
  });

  test("顶栏状态（segmentAlert）与验证摘要：普通过程试错+最终验证过→顶栏安静；认证失败/未明/中断/验证失败→明确状态", () => {
    const okWithRetries = [
      { role: "user", text: "修 bug", ts: "2026-12-09T02:00:00.000Z" },
      { role: "tool", name: "⚠️ Read", outcome: "error" as const, text: "ENOENT", ts: "2026-12-09T02:00:02.000Z" },
      { role: "tool", name: "验证", text: "./verify.sh", verify: { label: "verify.sh", scope: "./verify.sh", ok: false, trust: "exit" }, ts: "2026-12-09T02:00:10.000Z" },
      { role: "tool", name: "验证", text: "./verify.sh", verify: { label: "verify.sh", scope: "./verify.sh", ok: true, trust: "exit" }, ts: "2026-12-09T02:00:20.000Z" },
      { role: "assistant", text: "修完验证通过", ts: "2026-12-09T02:00:25.000Z" },
    ];
    const segsOk = splitConversation(okWithRetries);
    const teOk = matchSegmentTurnEnd(okWithRetries, segsOk, 0, [{ type: "completed", at: "2026-12-09T02:00:26.000Z", commandId: "c1" }]);
    expect(teOk?.type).toBe("completed");
    expect(segmentAlert({ seg: segsOk[0], msgs: okWithRetries, turnEnd: teOk })).toBeNull();
    expect(formatVerifySummary(segmentVerifications(okWithRetries, segsOk[0]))).toEqual({ text: "✓ verify.sh", tone: "ok" });

    // 认证失效、零工具错误 → 必须明确报「本轮失败」
    const authFail = [
      { role: "user", text: "查一下", ts: "2026-12-09T02:10:00.000Z" },
      { role: "system", name: "error", text: "⚠️ 登录过期", ts: "2026-12-09T02:10:02.000Z" },
    ];
    const segsAuth = splitConversation(authFail);
    expect(segsAuth[0].toolErrors).toBe(0);
    expect(segsAuth[0].systemErrors).toBe(1);
    expect(segmentAlert({ seg: segsAuth[0], msgs: authFail, turnEnd: { type: "failed", at: "2026-12-09T02:10:02.000Z" } })).toEqual({ tone: "bad", kind: "failed", label: "本轮失败" });

    // unknown-outcome / interrupted
    const clean = [{ role: "user", text: "跑", ts: "2026-12-09T02:20:00.000Z" }, { role: "assistant", text: "好", ts: "2026-12-09T02:20:05.000Z" }];
    const [segClean] = splitConversation(clean);
    expect(segmentAlert({ seg: segClean, msgs: clean, turnEnd: { type: "unknown-outcome", at: "2026-12-09T02:20:06.000Z" } })).toEqual({ tone: "warn", kind: "unknown", label: "结果待核实" });
    expect(segmentAlert({ seg: segClean, msgs: clean, turnEnd: { type: "interrupted", at: "2026-12-09T02:20:06.000Z" } })).toEqual({ tone: "muted", kind: "interrupted", label: "已中断" });

    // 多范围验证：A 失败 B 通过 → 顶栏「验证未通过」+ 过程入口「✗ 1 项失败 · 1 项通过」
    const multiVer = [
      { role: "user", text: "测试", ts: "2026-12-09T02:30:00.000Z" },
      { role: "tool", name: "验证", text: "bun test", verify: { label: "bun test", scope: "bun test", ok: false, trust: "exit" }, ts: "2026-12-09T02:30:05.000Z" },
      { role: "tool", name: "验证", text: "tsc", verify: { label: "tsc", scope: "tsc", ok: true, trust: "exit" }, ts: "2026-12-09T02:30:06.000Z" },
      { role: "assistant", text: "单测有一条挂", ts: "2026-12-09T02:30:07.000Z" },
    ];
    const [segMulti] = splitConversation(multiVer);
    expect(segmentAlert({ seg: segMulti, msgs: multiVer, turnEnd: { type: "completed", at: "2026-12-09T02:30:08.000Z" } })).toEqual({ tone: "bad", kind: "verify_failed", label: "验证未通过" });
    expect(formatVerifySummary(segmentVerifications(multiVer, segMulti))).toEqual({ text: "✗ 1 项失败 · 1 项通过", tone: "bad" });
  });
});
