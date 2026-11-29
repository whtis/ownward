// SSE 重连退避：第 n 次失败等 3s×n，封顶 30s——和旧 web/app.js 的 connectSSE 一致（纯逻辑，有单测）。
export const SSE_RETRY_STEP_MS = 3_000;
export const SSE_RETRY_MAX_MS = 30_000;
export function sseRetryDelayMs(retries: number): number {
  return Math.min(Math.max(1, Math.floor(retries)) * SSE_RETRY_STEP_MS, SSE_RETRY_MAX_MS);
}
