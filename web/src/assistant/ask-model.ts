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
/** 发给主助手 / 会话的那句话：结构化的「问题 → 选择」列表（它会原样写进派工指令或下一轮用户回复） */
export function askAnswerText(card: Pick<AssistantAskUser, "questions">, picks: readonly AskPick[], tr: Tr = zh, sep = "、"): string {
  const lines = [tr("我的选择：")];
  card.questions.forEach((q, i) => {
    const l = picks.find((p) => p.id === q.id)?.labels || [];
    lines.push(`${i + 1}. ${q.question} → ${l.length ? l.join(sep) : tr("没选，按默认")}`);
  });
  return lines.join("\n");
}

const DEFAULT_NONE_ANSWERS = new Set(["没选，按默认", "Not chosen, go with the default", "No choice, use the default"]);

function matchMultiLabels(rhs: string, labels: readonly string[]): string[] | null {
  const memo = new Map<number, string[] | null>();
  const dfs = (pos: number, picked: Set<string>): string[] | null => {
    if (pos === rhs.length) return [];
    if (memo.has(pos)) return memo.get(pos)!;
    for (const label of labels) {
      if (picked.has(label) || !rhs.startsWith(label, pos)) continue;
      const nextPos = pos + label.length;
      if (nextPos === rhs.length) return [label];
      for (const sep of ["、", ", "]) {
        if (rhs.startsWith(sep, nextPos)) {
          picked.add(label);
          const rest = dfs(nextPos + sep.length, picked);
          picked.delete(label);
          if (rest !== null) return [label, ...rest];
        }
      }
    }
    memo.set(pos, null);
    return null;
  };
  const matched = dfs(0, new Set());
  if (!matched || !matched.length) return null;
  const on = new Set(matched);
  return labels.filter((l) => on.has(l));
}

/** 从下一条用户消息还原问题卡的点选结果（若用户在输入框自由打字作答则返回 null） */
export function parseAskPicksFromText(card: Pick<AssistantAskUser, "questions">, text: string): AskPick[] | null {
  const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  if (lines[0] !== "我的选择：" && lines[0] !== "My choices:") return null;
  const bodyLines = lines.slice(1);
  if (bodyLines.length !== card.questions.length) return null;

  const picks: AskPick[] = [];
  for (let i = 0; i < card.questions.length; i++) {
    const q = card.questions[i]!;
    const prefix = `${i + 1}. ${q.question} → `;
    const line = bodyLines[i]!;
    if (!line.startsWith(prefix)) return null;
    const rhs = line.slice(prefix.length).trim();
    if (DEFAULT_NONE_ANSWERS.has(rhs)) continue;
    const optionLabels = q.options.map((o) => o.label);
    if (!q.multiSelect) {
      if (!optionLabels.includes(rhs)) return null;
      picks.push({ id: q.id, labels: [rhs] });
    } else {
      const matched = matchMultiLabels(rhs, optionLabels);
      if (!matched) return null;
      picks.push({ id: q.id, labels: matched });
    }
  }
  return picks;
}

/** 推导会话流中某张问题卡是否已作答：
 *  1) 卡片之后出现过 user 消息 → 已作答（能还原点选则高亮选项，自由文本作答则进入只读已答态）；
 *  2) 同轮内卡片之后已有后续工具或模型正文（如经请求坞作答后继续执行）→ 已作答只读；
 *  3) 否则处于待作答可点选态。 */
export function resolveSessionAskAnswer(
  card: AssistantAskUser,
  msgs: readonly { role: string; name?: string; text?: string; ts?: string }[],
  askIndex: number,
): AssistantAskUser["answer"] | undefined {
  if (card.answer) return card.answer;
  for (let j = askIndex + 1; j < msgs.length; j++) {
    const m = msgs[j]!;
    if (m.role === "user") {
      const parsed = parseAskPicksFromText(card, m.text || "");
      return parsed
        ? { ts: m.ts || "", picks: parsed }
        : { ts: m.ts || "", picks: [], freeform: true };
    }
  }
  for (let j = askIndex + 1; j < msgs.length; j++) {
    const m = msgs[j]!;
    if (m.role === "assistant" && (m.text || "").trim()) return { ts: m.ts || "", picks: [], freeform: true };
    if (m.role === "tool" && m.name !== "AskUserQuestion" && m.name !== "ask_question" && m.name !== "image") {
      return { ts: m.ts || "", picks: [], freeform: true };
    }
  }
  return undefined;
}
