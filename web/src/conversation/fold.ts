// 工具组折叠：旧 web/feed.js 的 foldToolRuns / isToolError / toolRunSubtitle / feedWindow 原样移植成 TS（语义一个字不改）。
// 为什么要移植而不是重写：同一个会话在 web 和手机上折法不同，等于给了用户两个事实（SELF.md 规则 12）。
// 预期表在 web/src/conversation/split.test.ts（安卓 FeedTest.kt、iOS SplitTests.swift 同表），改规则时三端一起改。
// 只有纯逻辑、不碰 DOM。

export type Msg = { role: string; name?: string; text?: string; ts?: string; images?: string[]; verify?: { label: string; scope?: string; ok: boolean | null; trust?: string }; [k: string]: unknown };
export type FoldItem<M = Msg> = { index: number; msg: M; msgs?: undefined } | { index: number; msgs: M[]; msg?: undefined };

/**
 * 把连续的工具调用折成一组。少于 minRun 条不折；图片行是内容不是过程，遇到就断组，绝不重排顺序。
 * 返回项要么是 {index, msg}（单条），要么是 {index, msgs}（一组）；index 是原列表里的正序起点，作展开状态的 key。
 * 两条不变量（有测试盯着）：index 唯一且严格递增；逐项展开还原就是原列表。
 */
const isInlineContentTool = (name?: string) => name === "image" || name === "AskUserQuestion" || name === "ask_question";

export function foldToolRuns<M extends Msg>(msgs: M[], minRun = 3): FoldItem<M>[] {
  const foldable = (i: number) => msgs[i].role === "tool" && !isInlineContentTool(msgs[i].name);
  const out: FoldItem<M>[] = [];
  for (let i = 0; i < msgs.length;) {
    if (!foldable(i)) { out.push({ index: i, msg: msgs[i] }); i++; continue; }
    let j = i + 1;
    while (j < msgs.length && foldable(j)) j++;
    if (j - i >= minRun) out.push({ index: i, msgs: msgs.slice(i, j) });
    else for (let k = i; k < j; k++) out.push({ index: k, msg: msgs[k] });
    i = j;
  }
  return out;
}

/** ⚠️ 出错 / ⛔ 已拒绝：服务端用这两个前缀标失败的工具行（agent-session.ts、runner-consumer.ts） */
export const isToolError = (m: Pick<Msg, "name">): boolean => /^(⚠️|⛔)/.test(m.name || "");

/** 折叠组收起时的副标题：还在跑显示当前这条（一眼看出卡在哪），跑完了显示这段都干了什么 */
export function toolRunSubtitle(msgs: Msg[], live: boolean): string {
  if (!msgs.length) return "";
  if (live) {
    const last = msgs[msgs.length - 1];
    return `${last.name || "tool"} ${(last.text || "").split("\n")[0]}`.trim();
  }
  const counts = new Map<string, number>();
  for (const m of msgs) if (!isToolError(m)) counts.set(m.name || "tool", (counts.get(m.name || "tool") || 0) + 1);
  const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return kinds.slice(0, 3).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ") + (kinds.length > 3 ? " …" : "");
}

/** 渲染窗口：只铺最后 limit 项（按折叠后的项算，组是整体）。长会话整块重建会把标签页的 JS 堆撑爆 */
export function feedWindow<T>(feed: T[], limit: number): { hidden: number; items: T[] } {
  if (!(limit > 0) || feed.length <= limit) return { hidden: 0, items: feed };
  return { hidden: feed.length - limit, items: feed.slice(feed.length - limit) };
}
