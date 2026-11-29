// Topic × Master 编排状态库（V4 Phase 3 总管操盘手模式）：
// 严格限制编排深度为 2 层（TIS.ME 总管 -> Topic Master 操盘手 -> Worker 执行者），持久化于 data/topics.json。
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA, ensureDir } from "../util.ts";

export type TopicStatus = "open" | "verifying" | "blocked" | "done";

export interface DebateSummary {
  id: string;
  question: string;
  verdict: "proceed" | "revise" | "hold";
  criticEngine: string;
  risks: string[];
  improvements: string[];
  finalPlan: string;
  at: string;
}

export interface VerificationReceipt {
  taskId: string;
  passed: boolean;
  gitClean: boolean;
  commitsAhead: number;
  changedFiles: number;
  conflictFiles: string[];
  exitCode: number | null;
  notes: string[];
  verifiedAt: string;
}

export interface TopicRecord {
  id: string;
  title: string;
  goal: string;
  status: TopicStatus;
  masterTaskId: string;
  masterRoleId?: string;
  dir: string;
  workerTaskIds: string[];
  summary?: string;
  debates: DebateSummary[];
  verifications: VerificationReceipt[];
  createdAt: string;
  updatedAt: string;
}

export const TOPIC_MAX_DEPTH = 2 as const;
export const TOPIC_ID_RE = /^tp-[a-z0-9]{6,20}$/;

const topicsFile = (root = DATA) => join(root, "topics.json");

export function newTopicId(): string {
  return `tp-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

export function loadTopics(root = DATA): TopicRecord[] {
  const file = topicsFile(root);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is TopicRecord =>
      !!item && typeof item === "object" && typeof item.id === "string" && typeof item.masterTaskId === "string"
    ).map((item) => ({
      ...item,
      workerTaskIds: Array.isArray(item.workerTaskIds) ? item.workerTaskIds : [],
      debates: Array.isArray(item.debates) ? item.debates : [],
      verifications: Array.isArray(item.verifications) ? item.verifications : [],
    }));
  } catch {
    return [];
  }
}

export function saveTopics(list: TopicRecord[], root = DATA): void {
  ensureDir(root);
  const file = topicsFile(root);
  const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function getTopic(id: string, root = DATA): TopicRecord | undefined {
  return loadTopics(root).find((t) => t.id === id);
}

export function topicByMasterTask(masterTaskId: string, root = DATA): TopicRecord | undefined {
  return loadTopics(root).find((t) => t.masterTaskId === masterTaskId);
}

export function createTopic(input: {
  id?: string;
  title: string;
  goal: string;
  masterTaskId: string;
  masterRoleId?: string;
  dir: string;
}, root = DATA): TopicRecord {
  const now = new Date().toISOString();
  const list = loadTopics(root);
  const record: TopicRecord = {
    id: input.id && TOPIC_ID_RE.test(input.id) ? input.id : newTopicId(),
    title: input.title.trim().slice(0, 120),
    goal: input.goal.trim().slice(0, 16_000),
    status: "open",
    masterTaskId: input.masterTaskId,
    ...(input.masterRoleId ? { masterRoleId: input.masterRoleId } : {}),
    dir: input.dir,
    workerTaskIds: [],
    debates: [],
    verifications: [],
    createdAt: now,
    updatedAt: now,
  };
  list.push(record);
  saveTopics(list, root);
  return record;
}

export function updateTopic(id: string, patch: Partial<Omit<TopicRecord, "id" | "createdAt">>, root = DATA): TopicRecord | null {
  const list = loadTopics(root);
  const idx = list.findIndex((t) => t.id === id);
  if (idx < 0) return null;
  const next: TopicRecord = {
    ...list[idx]!,
    ...patch,
    id: list[idx]!.id,
    createdAt: list[idx]!.createdAt,
    updatedAt: new Date().toISOString(),
  };
  list[idx] = next;
  saveTopics(list, root);
  return next;
}

export function appendTopicWorker(id: string, workerTaskId: string, root = DATA): TopicRecord | null {
  const cur = getTopic(id, root);
  if (!cur) return null;
  if (cur.workerTaskIds.includes(workerTaskId)) return cur;
  return updateTopic(id, { workerTaskIds: [...cur.workerTaskIds, workerTaskId] }, root);
}

export function recordTopicDebate(id: string, debate: DebateSummary, root = DATA): TopicRecord | null {
  const cur = getTopic(id, root);
  if (!cur) return null;
  return updateTopic(id, { debates: [...cur.debates, debate] }, root);
}

export function recordTopicVerification(id: string, receipt: VerificationReceipt, root = DATA): TopicRecord | null {
  const cur = getTopic(id, root);
  if (!cur) return null;
  const filtered = cur.verifications.filter((v) => v.taskId !== receipt.taskId);
  return updateTopic(id, { verifications: [...filtered, receipt] }, root);
}
