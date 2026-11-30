// ask_user 工具（只给 Ownward 主会话 org-main，多角色编排「可见性」：派活前一次问清决策点）。卡的格式、校验、台账在 ask-ledger.ts；
// 投影进主对话在 assistant.ts（orgTurnReplies / sweepStrayAsks）。调用只落台账、立刻返回，不等用户：用户答完是一条普通的新消息。
import { DATA } from "./util.ts";
import { registerAgentTool, type ToolCaller } from "./agent-tool-registry.ts";
import { MainError } from "./agent-mcp.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { userMsgIdOf } from "./org-main.ts";
import type { WorkTask } from "./dispatch.ts";
import { HEADER_MAX, OPTIONS_MAX, OPTIONS_MIN, QUESTIONS_MAX, appendAsk, readAsks, validateQuestions } from "./ask-ledger.ts";

const DEDUPE_MS = 10 * 60_000;

export interface AskUserDeps {
  root: string;
  /** 调用方（org-main）会话的命令：解这一轮是哪句 user（org-main.ts userMsgIdOf，同一规则） */
  callerCommands: (orgTask: WorkTask) => Pick<BridgeCommand, "kind" | "terminal" | "clientMutationId" | "createdAt">[];
  now: () => number;
}
const realDeps = (): AskUserDeps => ({
  root: DATA,
  callerCommands: (orgTask) => {
    const s = new SessionRepository(DATA).getByTaskId(orgTask.id);
    return s ? new SessionRunnerBridgeStore(DATA).list(s.id) : [];
  },
  now: () => Date.now(),
});
export const ASK_RETURN_NOTE = "问题已经给用户了，用户答完会作为一条新消息送来；这一轮到此结束，不要继续派活。";
const newAskId = () => `ask-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

export async function askUserTool(c: ToolCaller, args: Record<string, unknown>, deps: AskUserDeps = realDeps()): Promise<unknown> {
  if (c.kind !== "org-main" || c.mainTask.kind !== "org-main") throw new MainError("这个工具只给 Ownward 主会话");
  const questions = validateQuestions(args.questions);
  const userMsgId = userMsgIdOf(deps.callerCommands(c.mainTask)) ?? "", now = deps.now();
  const rawThreadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
  let threadId: string | undefined;
  if (rawThreadId) {
    const { readThread, resolveCurrentThreadRoot } = await import("./assistant.ts");
    threadId = resolveCurrentThreadRoot(readThread(deps.root), rawThreadId, userMsgId);
  }
  // 同一句话里重复调（模型重试）：同样的题 10 分钟内回原卡，不出两张一样的
  const same = JSON.stringify(questions);
  const seen = readAsks(deps.root).find((r) => r.orgTaskId === c.mainTask.id && r.userMsgId === userMsgId && JSON.stringify(r.questions) === same && now - (Date.parse(r.at) || 0) < DEDUPE_MS);
  if (seen) return { ask_id: seen.id, deduped: true, note: ASK_RETURN_NOTE };
  const id = newAskId();
  appendAsk({ ev: "asked", id, orgTaskId: c.mainTask.id, userMsgId, ...(threadId ? { threadId } : {}), questions, modelInput: true, at: new Date(now).toISOString() }, deps.root);
  return { ask_id: id, questions: questions.length, note: ASK_RETURN_NOTE };
}

registerAgentTool({
  name: "ask_user", kinds: ["org-main"],
  inputSchema: { type: "object", properties: {
    questions: { type: "array", minItems: 1, maxItems: QUESTIONS_MAX, description: `1–${QUESTIONS_MAX} 道题，一次问完`, items: { type: "object", properties: {
      id: { type: "string", description: "题目 id（可省略，缺省 q1、q2…）" },
      question: { type: "string", description: "问题本身，一句话问清楚" },
      header: { type: "string", description: `短标签，≤ ${HEADER_MAX} 字（如「范围」「上线方式」）` },
      multiSelect: { type: "boolean", description: "true = 可多选；缺省单选" },
      options: { type: "array", minItems: OPTIONS_MIN, maxItems: OPTIONS_MAX, description: `${OPTIONS_MIN}–${OPTIONS_MAX} 个选项`, items: { type: "object", properties: {
        label: { type: "string", description: "选项名，几个字" },
        description: { type: "string", description: "一句说明：选它意味着什么、代价是什么" },
        recommended: { type: "boolean", description: "true = 推荐项（单选题最多一个）" },
      }, required: ["label", "description"], additionalProperties: false } },
    }, required: ["question", "options"], additionalProperties: false } },
    thread_id: { type: "string", description: "可选：用户这句话是在续【当前对话卡片】里的某张已有卡片时，填入对应的 thread_id；新事项不填" },
  }, required: ["questions"], additionalProperties: false },
  description: "要动手的活遇到会直接改变做法或工作量的决策点、而 vault 和 consult_role 都答不了时，一次把问题交给用户：1–4 道题，每题 2–4 个选项，给推荐项和一句说明。用户在主对话里看到一张卡，点选或直接打字回答。调用后立刻返回，这一轮到此结束，不要继续派活；用户的回答会作为一条新消息送来。小事不要问。",
  handler: (c, a) => askUserTool(c, a),
});
