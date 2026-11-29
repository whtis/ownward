// ask_user 卡的纯逻辑：一开始选上什么、点一下怎么变、能不能提交、发给主助手的那句话。只给 AskUserCard.tsx 用（和它进同一个按需 chunk；
// 卡还在不在等你 askWaiting 在 model.ts，主对话的块状态要用）。
import type { AskPick, AssistantAskUser } from "../types.ts";

type Tr = (key: string, ...args: Array<string | number>) => string;
const zh: Tr = (key) => key;

/** 一开始选上什么：推荐项（多数时候直接点提交就行） */
export function askInitialPicks(card: Pick<AssistantAskUser, "questions">): Record<string, string[]> {
  return Object.fromEntries(card.questions.map((q) => [q.id, q.options.filter((o) => o.recommended).map((o) => o.label).slice(0, q.multiSelect ? undefined : 1)]));
}
/** 点了一个选项：单选换成它，多选开关它（按卡上的顺序排） */
export function askToggle(q: AssistantAskUser["questions"][number], cur: readonly string[], label: string): string[] {
  if (!q.multiSelect) return [label];
  const on = new Set(cur);
  if (on.has(label)) on.delete(label); else on.add(label);
  return q.options.map((o) => o.label).filter((l) => on.has(l));
}
/** 每题都选了至少一个才能提交 */
export const askComplete = (card: Pick<AssistantAskUser, "questions">, picks: Record<string, readonly string[]>): boolean => card.questions.every((q) => (picks[q.id] || []).length > 0);
/** 提交给服务端的 picks（只带选了的题） */
export const askPickList = (card: Pick<AssistantAskUser, "questions">, picks: Record<string, readonly string[]>): AskPick[] =>
  card.questions.filter((q) => (picks[q.id] || []).length).map((q) => ({ id: q.id, labels: [...picks[q.id]!] }));
/** 发给主助手的那句话：结构化的「问题 → 选择」列表（它会原样写进派工指令） */
export function askAnswerText(card: Pick<AssistantAskUser, "questions">, picks: readonly AskPick[], tr: Tr = zh, sep = "、"): string {
  const lines = [tr("我的选择：")];
  card.questions.forEach((q, i) => {
    const l = picks.find((p) => p.id === q.id)?.labels || [];
    lines.push(`${i + 1}. ${q.question} → ${l.length ? l.join(sep) : tr("没选，按默认")}`);
  });
  return lines.join("\n");
}
