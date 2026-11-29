// 「最近用过的事项」按角色记在本地（roleId → taskId 列表）：输入框上方的快捷切换只按人主动打开过的顺序排，不跟 lastAt。
// 后台刷新（SSE / 轮询 / 定时任务）只更新行状态，不重排——列表种过一次之后，只有「打开某件事」「归档」会改它。
// 存不下（隐私模式 / 配额满）就退回内存；坏 JSON 当空，绝不让界面崩。角色先后按 LRU 裁剪，条数有上限。
import { signal } from "@preact/signals";

const KEY = "ownward-role-recents-v1", SEEDED_KEY = "ownward-role-recents-seeded-v1";
const MAX_ROLES = 24, MAX_PER_ROLE = 12;
export type RecentsBook = Record<string, string[]>;

/** 磁盘 / 内存里读出来的东西一律当外部输入：只留 roleId → 非空字符串数组，去重、截断。坏形状整条丢掉。 */
export function cleanRecents(value: unknown): RecentsBook {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const book: RecentsBook = {};
  for (const [role, ids] of Object.entries(value as Record<string, unknown>)) {
    if (!role || role.length > 200 || !Array.isArray(ids)) continue;
    const list = [...new Set(ids.filter((id): id is string => typeof id === "string" && !!id && id.length <= 200))].slice(0, MAX_PER_ROLE);
    if (!list.length) continue;
    book[role] = list;
    if (Object.keys(book).length >= MAX_ROLES) break;
  }
  return book;
}
function read(): RecentsBook {
  try { return cleanRecents(JSON.parse(localStorage.getItem(KEY) || "null")); } catch { return {}; }
}
function readSeeded(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEDED_KEY) || "null");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x && x.length <= 200).slice(0, MAX_ROLES) : []);
  } catch { return new Set(); }
}

/** 本地记录（信号：写一次快捷切换就跟着重画）。 */
export const recentsBook = signal<RecentsBook>(read());
/** 这些角色已经用「未归档候选」种过一次：之后只由人打开 / 归档改变，不再被 lastAt 自动补位。 */
const seededRoles = readSeeded();
export const recentsOf = (roleId: string): string[] => (roleId ? recentsBook.value[roleId] || [] : []);

function persistSeeded() {
  try { localStorage.setItem(SEEDED_KEY, JSON.stringify([...seededRoles])); } catch { /* 存不住只影响本次 */ }
}

function publish(next: RecentsBook) {
  // 角色的先后 = LRU：最近动过的排最后，裁剪时先丢最早的那几个
  const order = Object.keys(next);
  while (order.length > MAX_ROLES) delete next[order.shift()!];
  recentsBook.value = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 存不住就只留本次页面的内存 */ }
}

/** 主动打开一件事：升到最前。已经是第一条就什么都不做（重复点 / 深链重进不重写）。 */
export function visitRecent(roleId: string, taskId: string) {
  if (!roleId || !taskId) return;
  const cur = recentsOf(roleId);
  if (cur[0] === taskId) return;
  const next = { ...recentsBook.value };
  delete next[roleId];
  next[roleId] = [taskId, ...cur.filter((id) => id !== taskId)].slice(0, MAX_PER_ROLE);
  publish(next);
}

/** 第一次用这个角色：把「已经访问过的」放前面，再用未归档候选（按 lastAt）补足到最多 5 个，只种一次。
 *  之后后台 lastAt 再变也不重排、不自动补位；人打开新事项仍照常升到最前。 */
export function seedRecents(roleId: string, taskIds: readonly string[]) {
  if (!roleId || seededRoles.has(roleId) || !taskIds.length) return;
  const merged = [...new Set([...recentsOf(roleId), ...taskIds])].slice(0, MAX_PER_ROLE);
  if (!merged.length) return;
  const next = { ...recentsBook.value };
  delete next[roleId];
  next[roleId] = merged;
  seededRoles.add(roleId);
  publish(next);
  persistSeeded();
}

/** 归档后不再占快捷位（恢复只回右栏，不自动回到快捷切换——那会打乱人已经记熟的顺序）。 */
export function dropRecent(roleId: string, taskId: string) {
  const cur = recentsOf(roleId);
  if (!cur.includes(taskId)) return;
  const list = cur.filter((id) => id !== taskId);
  const next = { ...recentsBook.value };
  delete next[roleId];
  if (list.length) next[roleId] = list;
  publish(next);
}

/** MRU 全部失效（都归档了 / 都不在候选里）：把按 lastAt 得到的 fallback 固定下来，之后刷新不再跟着跳。 */
export function replaceRecents(roleId: string, taskIds: readonly string[]) {
  if (!roleId) return;
  const list = [...new Set(taskIds)].slice(0, MAX_PER_ROLE);
  const next = { ...recentsBook.value };
  delete next[roleId];
  if (list.length) next[roleId] = list;
  seededRoles.add(roleId);
  publish(next);
  persistSeeded();
}

export function resetRecentsForTests() {
  recentsBook.value = {};
  seededRoles.clear();
  try { localStorage.removeItem(KEY); localStorage.removeItem(SEEDED_KEY); } catch { /* 无 storage */ }
}
