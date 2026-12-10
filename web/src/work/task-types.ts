// fix2 工作区的手抄类型（src/contract/fix2-work.ts 的子集）。单独一个零依赖文件：根 tsc 的 test/contract/web-mirror.ts 要引它，
// 而 task-actions.ts 一路引到 DOM（根 tsconfig 没有 DOM lib）。
/** /api/tasks 一行里用到的几项（contract TaskFactsSource） */
export type TaskFacts = { id: string; mode: string; status: string; flightState?: string };
/** GET /api/sessions/pinned 的一行（pinned-sessions.ts PinnedSession） */
export type PinnedKind = "task" | "cc" | "room";
export type PinnedView = { kind: PinnedKind; ref: string; project?: string; title?: string; cwd?: string; pinnedAt: number };
/** /api/dev/messages 的 threads（订阅了 PR 的任务才有） */
export type DevThreadsView = { keys: string[]; inbox: number };
