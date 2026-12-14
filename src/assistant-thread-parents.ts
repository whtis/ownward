interface ThreadMessage {
  id: string;
  role: string;
  divider?: true;
  replyTo?: string;
  threadId?: string;
  answers?: { askId: string };
  askUser?: { id: string };
  ask?: unknown;
  resolves?: string;
  dispatch?: { taskId: string; mode?: "new" | "follow" };
}

/**
 * 纯函数：计算消息流中每一轮（user.id）归属的事项根 key（与 web/src/assistant/model.ts asThreads、移动端同口径）。
 * 只允许后出现的轮次向先出现的轮次归并（pi < ci），天然无环且保证根永远是这件事最早的一问。
 */
export function threadParents(msgs: readonly ThreadMessage[]) {
  const order = new Map<string, number>();
  const parent = new Map<string, string>();
  const askOwner = new Map<string, string>();
  const roleAskOwner = new Map<string, string>();
  const taskOwner = new Map<string, string>();
  const noteKey = (k: string) => { if (k && !order.has(k)) order.set(k, order.size); };
  const link = (child: string, cand: string | undefined) => {
    if (!child || !cand || child === cand || parent.has(child)) return;
    const ci = order.get(child), pi = order.get(cand);
    if (ci !== undefined && pi !== undefined && pi < ci) parent.set(child, cand);
  };
  for (const m of msgs) {
    if (m.divider) continue;
    const k = m.role === "user" ? m.id : (m.replyTo || m.id);
    noteKey(k);
    if (m.role === "user") {
      if (m.threadId) link(k, m.threadId);
      if (m.answers?.askId) link(k, askOwner.get(m.answers.askId));
    } else {
      if (m.askUser?.id && !askOwner.has(m.askUser.id)) askOwner.set(m.askUser.id, m.threadId || k);
      if (m.ask && !roleAskOwner.has(m.id)) roleAskOwner.set(m.id, m.threadId || k);
      if (m.threadId) link(k, m.threadId);
      if (m.resolves) link(k, roleAskOwner.get(m.resolves));
      if (m.dispatch?.taskId) {
        const prev = taskOwner.get(m.dispatch.taskId);
        if (!prev) taskOwner.set(m.dispatch.taskId, m.threadId || k);
        else if (m.dispatch.mode === "follow") link(k, prev);
      }
    }
  }
  const rootOf = (key: string): string => {
    let cur = key;
    const seen = new Set<string>();
    while (parent.has(cur) && !seen.has(cur)) { seen.add(cur); cur = parent.get(cur)!; }
    return cur;
  };
  return { rootOf, taskOwner };
}
