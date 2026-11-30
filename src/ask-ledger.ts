// ask_user 的卡与台账（工具本身在 ask-user.ts，只给 Ownward 主会话 org-main）：派活前遇到会直接改变做法或工作量的决策点，一次把 1–4 道题交给用户，每题 2–4 个选项、
// 带推荐项和一句说明。工具调用时只落台账、立刻返回（「问题已经给用户了……这一轮到此结束」），不等用户——用户答完是一条普通的新消息。
//
// 台账 data/assistant/asks.jsonl（0600，只追加，坏行跳过；和 consult-ledger.ts 同一套路）：一行一张卡（ev=asked），全文。
// 投影在 assistant.ts：这一轮到终态时 orgTurnReplies 把这一轮（userMsgId 对得上）的卡追加成主对话里的一条回话（askUser 字段 +
// 纯文本兜底正文，iOS / Android 不认识 askUser，照旧画正文）；对不上哪一轮的由 sweepStrayAsks 补。答了没有不在这里记：
// 用户提交 = 一条带 answers.askId 的 user 消息（assistantSend），已答 / 选了什么从线程读，重复提交按 askId 幂等。
//
// 红线 4：题目和选项都是模型写的，卡和台账都打 modelInput；用户的选择是人的话，但它引出的派工指令由模型再写，任务照常打 modelInput。
import { appendFileSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { DATA, ensureDir } from "./util.ts";

/** 题目不合规：话写给模型看（工具报错原样回给它，让它改了重调） */
export class AskError extends Error {}

export interface AskOption { label: string; description: string; recommended?: true }
export interface AskQuestion { id: string; question: string; header?: string; multiSelect?: true; options: AskOption[] }
/** 一题选了什么（label 原样）。没出现的题 = 用户没选（按默认推进） */
export interface AskPick { id: string; labels: string[] }
export interface AskRecord { ev: "asked"; id: string; orgTaskId: string; userMsgId: string; threadId?: string; questions: AskQuestion[]; modelInput: true; at: string }

export const QUESTIONS_MAX = 4, OPTIONS_MIN = 2, OPTIONS_MAX = 4, HEADER_MAX = 12, QUESTION_TEXT_MAX = 300, LABEL_MAX = 40, DESCRIPTION_MAX = 160;
const QID = /^[A-Za-z0-9_-]{1,32}$/;
const len = (s: string) => [...s].length;

/** 校验模型给的题目（纯函数）。不合规就抛 AskError，话写给模型看、让它改了重调。id 缺省按顺序补 q1… */
export function validateQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw) || !raw.length) throw new AskError("questions 不能为空：至少 1 道题");
  if (raw.length > QUESTIONS_MAX) throw new AskError(`一次最多 ${QUESTIONS_MAX} 道题（给了 ${raw.length} 道）：只问会直接改变做法或工作量的，其余按默认推进`);
  const ids = new Set<string>();
  return raw.map((q: any, i) => {
    const n = `第 ${i + 1} 题`;
    if (!q || typeof q !== "object") throw new AskError(`${n}不是对象`);
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) throw new AskError(`${n}的 question 是空的`);
    if (len(question) > QUESTION_TEXT_MAX) throw new AskError(`${n}的 question 太长（上限 ${QUESTION_TEXT_MAX} 字）：一句话问清楚`);
    const id = q.id === undefined || q.id === null || q.id === "" ? `q${i + 1}` : String(q.id);
    if (!QID.test(id)) throw new AskError(`${n}的 id 只能是 1–32 位字母、数字、下划线、短横线`);
    if (ids.has(id)) throw new AskError(`${n}的 id「${id}」和前面的重复了`);
    ids.add(id);
    const header = typeof q.header === "string" ? q.header.trim() : "";
    if (q.header !== undefined && typeof q.header !== "string") throw new AskError(`${n}的 header 要是字符串`);
    if (len(header) > HEADER_MAX) throw new AskError(`${n}的 header 太长（上限 ${HEADER_MAX} 字）：写成几个字的短标签`);
    if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean") throw new AskError(`${n}的 multiSelect 要是 true / false`);
    const multi = q.multiSelect === true;
    if (!Array.isArray(q.options) || q.options.length < OPTIONS_MIN) throw new AskError(`${n}至少要 ${OPTIONS_MIN} 个选项`);
    if (q.options.length > OPTIONS_MAX) throw new AskError(`${n}最多 ${OPTIONS_MAX} 个选项（给了 ${q.options.length} 个）`);
    const labels = new Set<string>();
    const options: AskOption[] = q.options.map((o: any, j: number) => {
      const m = `${n}第 ${j + 1} 个选项`;
      if (!o || typeof o !== "object") throw new AskError(`${m}不是对象`);
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) throw new AskError(`${m}的 label 是空的`);
      if (len(label) > LABEL_MAX) throw new AskError(`${m}的 label 太长（上限 ${LABEL_MAX} 字）`);
      if (labels.has(label)) throw new AskError(`${m}的 label「${label}」和同一题的另一个重复了`);
      labels.add(label);
      const description = typeof o.description === "string" ? o.description.trim() : "";
      if (!description) throw new AskError(`${m}缺一句说明（description）：写清选它意味着什么`);
      if (len(description) > DESCRIPTION_MAX) throw new AskError(`${m}的 description 太长（上限 ${DESCRIPTION_MAX} 字）`);
      if (o.recommended !== undefined && typeof o.recommended !== "boolean") throw new AskError(`${m}的 recommended 要是 true / false`);
      return { label, description, ...(o.recommended === true ? { recommended: true as const } : {}) };
    });
    if (!multi && options.filter((o) => o.recommended).length > 1) throw new AskError(`${n}是单选，只能有一个推荐项`);
    return { id, question, ...(header ? { header } : {}), ...(multi ? { multiSelect: true as const } : {}), options };
  });
}

/** 用户提交的选择（纯函数）：题 id、label 都只认卡上有的；单选最多一个；没出现的题算没选。不合规回一句给人看的原因 */
export function validatePicks(questions: readonly AskQuestion[], raw: unknown): { ok: true; picks: AskPick[] } | { ok: false; msg: string } {
  if (!Array.isArray(raw)) return { ok: false, msg: "选择的格式不对" };
  const seen = new Set<string>(), picks: AskPick[] = [];
  for (const p of raw as any[]) {
    const q = questions.find((x) => x.id === p?.id);
    if (!q) return { ok: false, msg: "选择里有卡上没有的题" };
    if (seen.has(q.id)) return { ok: false, msg: "同一题提交了两次" };
    seen.add(q.id);
    const labels = Array.isArray(p.labels) ? [...new Set((p.labels as unknown[]).map(String))] : [];
    if (labels.some((l) => !q.options.some((o) => o.label === l))) return { ok: false, msg: `「${q.question.slice(0, 40)}」里有卡上没有的选项` };
    if (!q.multiSelect && labels.length > 1) return { ok: false, msg: `「${q.question.slice(0, 40)}」是单选` };
    if (labels.length) picks.push({ id: q.id, labels });
  }
  return { ok: true, picks };
}

/** 卡上作答那句话的正文：按 picks 由服务端生成（和网页 askAnswerText 同一个样子）。不用客户端带来的正文——
 *  主会话读的是正文、卡上显示的是 picks，两边必须是同一份（评审 L2）。没选的题写「没选，按默认」 */
export function askAnswerText(questions: readonly AskQuestion[], picks: readonly AskPick[]): string {
  const lines = ["我的选择："];
  questions.forEach((q, i) => {
    const l = picks.find((p) => p.id === q.id)?.labels ?? [];
    lines.push(`${i + 1}. ${q.question} → ${l.length ? l.join("、") : "没选，按默认"}`);
  });
  return lines.join("\n");
}

/** 卡的纯文本兜底（markdown）：主对话里这条回话的正文。iOS / Android 不认识 askUser，看的就是它，照着打字回答也行 */
export function askFallbackText(questions: readonly AskQuestion[]): string {
  const lines = ["开工前有几件事需要你定（可以直接回复）："];
  questions.forEach((q, i) => {
    lines.push("", `${i + 1}. ${q.header ? `**${q.header}** ` : ""}${q.question}${q.multiSelect ? "（可多选）" : ""}`);
    for (const o of q.options) lines.push(`   - ${o.label}${o.recommended ? "（推荐）" : ""}：${o.description}`);
  });
  return lines.join("\n");
}

// ---- 台账 ----
export const asksFile = (root = DATA) => join(root, "assistant", "asks.jsonl");
export function appendAsk(r: AskRecord, root = DATA): void {
  ensureDir(join(root, "assistant"));
  appendFileSync(asksFile(root), JSON.stringify(r) + "\n", { mode: 0o600 });
}
export function parseAsks(raw: string): AskRecord[] {
  const out: AskRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e?.ev === "asked" && typeof e.id === "string" && Array.isArray(e.questions)) out.push({ ...e, orgTaskId: String(e.orgTaskId ?? ""), userMsgId: String(e.userMsgId ?? "") });
    } catch { /* 坏行跳过：一行写坏不该让别的卡读不出来 */ }
  }
  return out;
}
export function readAsks(root = DATA): AskRecord[] {
  const f = asksFile(root);
  if (!existsSync(f)) return [];
  try { return parseAsks(readFileSync(f, "utf8")); } catch { return []; }
}

