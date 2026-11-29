// 看板卡上的 diffstat（DESIGN.md §6「列表行 · 右侧 diffstat」、今日页右栏「项目」行）：只给 kind: "task" 的卡。
//
// 算法与 repo-panel.ts 的任务 diff 一致：基线 startHead（不再是 HEAD 的祖先就回退 HEAD）→ git diff --numstat <base>
// 汇总；未跟踪文件（ls-files --others --exclude-standard）每个计 1 个文件、行数按文件实际行数计入 add
// （repoDiff 也把未跟踪文件附在 diff 后面）。二进制 / 超过 1MB / 第 500 个以后的未跟踪文件只计文件数不计行。
// cwd 不在 / 不是 git 仓库 / git 出错 → null，卡上不带字段（规则 9：0 不能读成「没改动」）。
//
// 成本：看板每 5s 检查一次变化、变了就整份重算，绝不能每次都对每个任务跑 git。按任务 id 缓存 { at, lastAt, value }：
//   在跑（column=running）的 30s 内复用；其余只在 lastAt 变了（或 cwd / startHead 变了）才重算；
//   同时最多 3 个任务在算（每个任务内部的 git 串行跑，所以同时最多 3 个 git 进程），单个 git 超时 10s。
// 一致性：有旧值时先给旧值、后台重算（stale-while-revalidate），算出来不一样就 onChange → 下一帧带上新值；
//   完全没算过的（daemon 刚起 / 新任务）当场最多等 coldWaitMs，等不到的这一帧不带、算完 onChange 补一帧。
import { existsSync, openSync, readSync, closeSync, readFileSync, statSync } from "fs";
import { isAbsolute, join } from "path";
import type { WorkItem } from "./work-items.ts";
import { run } from "./util.ts";

export interface WorkDiffstat { files: number; add: number; del: number }
export type DiffstatGit = (args: string[]) => Promise<{ code: number; stdout: string }>;
const GIT_TIMEOUT_MS = 10_000;
const realGit: DiffstatGit = (args) => run(["git", ...args], { timeoutMs: GIT_TIMEOUT_MS, env: { GIT_OPTIONAL_LOCKS: "0" } });

const UNTRACKED_LINE_LIMIT = 500, UNTRACKED_MAX_BYTES = 1024 * 1024;
function countLines(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size === 0 || st.size > UNTRACKED_MAX_BYTES) return 0;
    const head = Buffer.alloc(Math.min(8000, st.size));
    const fd = openSync(path, "r");
    try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
    if (head.includes(0)) return 0;   // 二进制：git numstat 也是 -
    const text = readFileSync(path);
    let n = 0;
    for (let i = 0; i < text.length; i++) if (text[i] === 10) n++;
    return text[text.length - 1] === 10 ? n : n + 1;
  } catch { return 0; }
}

/** 一个任务工作区相对基线的 diffstat；拿不到回 null */
export async function computeDiffstat(cwd: string, startHead: string | undefined, git: DiffstatGit = realGit): Promise<WorkDiffstat | null> {
  if (!cwd || !isAbsolute(cwd) || !existsSync(cwd)) return null;
  let base = "HEAD";
  if (startHead && /^[0-9a-f]{7,64}$/i.test(startHead)) {
    const ok = await git(["-C", cwd, "merge-base", "--is-ancestor", startHead, "HEAD"]);
    if (ok.code === 0) base = startHead;
  }
  const ns = await git(["-C", cwd, "diff", "--numstat", base]);
  if (ns.code !== 0) return null;
  const out: WorkDiffstat = { files: 0, add: 0, del: 0 };
  for (const line of ns.stdout.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) continue;
    out.files++;
    if (m[1] !== "-") out.add += +m[1];
    if (m[2] !== "-") out.del += +m[2];
  }
  const ut = await git(["-C", cwd, "ls-files", "--others", "--exclude-standard", "-z"]);
  if (ut.code !== 0) return null;
  const extra = ut.stdout.split("\0").filter(Boolean);
  out.files += extra.length;
  for (const f of extra.slice(0, UNTRACKED_LINE_LIMIT)) out.add += countLines(join(cwd, f));
  return out;
}

interface Entry { at: number; lastAt: number; key: string; value: WorkDiffstat | null }
export interface DiffstatTask { id: string; cwd?: string; startHead?: string; workspaceKind?: "scratch" }
export interface DiffstatCacheOptions {
  git?: DiffstatGit; now?: () => number; concurrency?: number; runningTtlMs?: number; coldWaitMs?: number;
  /** 后台算完、值和缓存里的不一样：通知看板再推一帧 */
  onChange?: () => void;
}

export function createDiffstatCache(opts: DiffstatCacheOptions = {}) {
  const git = opts.git ?? realGit, now = opts.now ?? Date.now, limit = opts.concurrency ?? 3;
  const ttl = opts.runningTtlMs ?? 30_000, coldWait = opts.coldWaitMs ?? 2_000;
  const cache = new Map<string, Entry>(), inflight = new Map<string, Promise<void>>();
  const queue: (() => void)[] = [];
  let active = 0;
  const stats = { computed: 0, maxActive: 0 };
  const slot = () => new Promise<void>((resolve) => {
    const go = () => { active++; stats.maxActive = Math.max(stats.maxActive, active); resolve(); };
    if (active < limit) go(); else queue.push(go);
  });
  const release = () => { active--; queue.shift()?.(); };

  function refresh(id: string, cwd: string, startHead: string | undefined, lastAt: number, key: string): Promise<void> {
    const job = (async () => {
      await slot();
      let value: WorkDiffstat | null = null;
      try { value = await computeDiffstat(cwd, startHead, git); } catch { value = null; } finally { release(); }
      stats.computed++;
      const prev = cache.get(id);
      cache.set(id, { at: now(), lastAt, key, value });
      if (JSON.stringify(prev?.value ?? null) !== JSON.stringify(value)) try { opts.onChange?.(); } catch { /* 通知失败等下一次定时检查 */ }
    })().finally(() => inflight.delete(id));
    inflight.set(id, job);
    return job;
  }

  return {
    stats,
    entries: cache as ReadonlyMap<string, Entry>,
    /** 给 task 卡带上缓存里的 diffstat（顺手安排过期的重算）；其它卡原样返回 */
    async apply(items: WorkItem[], tasks: readonly DiffstatTask[]): Promise<WorkItem[]> {
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const cold: Promise<void>[] = [];
      const t = now();
      for (const it of items) {
        if (it.kind !== "task") continue;
        const task = byId.get(it.id);
        if (!task?.cwd || task.workspaceKind === "scratch") continue;
        const key = `${task.cwd}\0${task.startHead ?? ""}`, e = cache.get(it.id);
        const stale = !e || e.key !== key || (it.column === "running" ? t - e.at >= ttl : e.lastAt !== it.lastAt);
        if (!stale) continue;
        const job = inflight.get(it.id) ?? refresh(it.id, task.cwd, task.startHead, it.lastAt, key);
        if (!e || e.key !== key) cold.push(job);
      }
      if (cold.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(cold), new Promise<void>((r) => { timer = setTimeout(r, coldWait); })]);
        clearTimeout(timer);
      }
      if (cache.size > 400) { const keep = new Set(items.map((x) => x.id)); for (const id of cache.keys()) if (!keep.has(id)) cache.delete(id); }
      return items.map((it) => {
        if (it.kind !== "task") return it;
        const e = cache.get(it.id), task = byId.get(it.id);
        if (!e?.value || !task?.cwd || task.workspaceKind === "scratch" || e.key !== `${task.cwd}\0${task.startHead ?? ""}`) return it;
        return { ...it, diffstat: { ...e.value } };
      });
    },
    /** 测试用：等手上的重算都跑完 */
    async idle(): Promise<void> { while (inflight.size) await Promise.all([...inflight.values()]); },
  };
}
export type DiffstatCache = ReturnType<typeof createDiffstatCache>;
