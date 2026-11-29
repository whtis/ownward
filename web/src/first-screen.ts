// 首屏先后（W5，4519 实测：打开一件事时 /api/dev/messages 排在 pinned / dismissed / usage / verticals 之后才发，390 宽 8 秒还在「正在载入会话…」）。
// 浏览器对同源 HTTP/1.1 只开 6 条连接、SSE 还长占一条：次要请求一起抢，主数据就得排队。
// 规矩：看板 / 一件事 / 会话 DTO 先走；额度、扩展入口、置顶 / 隐藏项目这些「有更好、没有也能用」的，等首屏画出来（或最多 FALLBACK_MS）再拉。
let done = false;
const waiters: (() => void)[] = [];
export const FIRST_SCREEN_FALLBACK_MS = 3_000;

/** 首屏主数据到了（WorkPage：看板 + 选中会话都回来了；别的 tab 挂载即算）。重复调用无害 */
export function firstScreenDone() {
  if (done) return;
  done = true;
  // 再让一帧：主数据刚进 signal，先把它画出来
  // 再让一帧：主数据刚进 signal，先把它画出来。后台标签页 / 无头环境 rAF 可能不来，100ms 兜底
  let ran = false;
  const run = () => { if (ran) return; ran = true; for (const fn of waiters.splice(0)) { try { fn(); } catch (e) { console.error(e); } } };
  setTimeout(run, 100);
  try { if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(run, 0)); } catch { /* 没有 rAF：等兜底 */ }
}

/** 次要请求：首屏之后再发 */
export function afterFirstScreen(fn: () => void) {
  if (done) { fn(); return; }
  waiters.push(fn);
}

export function firstScreenPending(): boolean { return !done; }

if (typeof setTimeout === "function") setTimeout(firstScreenDone, FIRST_SCREEN_FALLBACK_MS);

/** 测试用：回到「首屏还没好」 */
export function resetFirstScreenForTests() { done = false; waiters.length = 0; }
