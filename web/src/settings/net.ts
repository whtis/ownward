// 设置页自己的请求小工具：控制面 / Skill 接口的失败信封是 { error: { code, message } } 或 { error: "CODE", message }，
// 和 api.ts postResult 认的 { ok:false, msg } 不一样；重启 daemon 的第一段 ok:false 但带 needConfirm，也不能被折成「失败」。
// 所以这里只回 { status, body }，由调用方按各自的契约判断——不抛、不吞（规则 9）。
export type Raw<T = any> = { status: number; ok: boolean; body: T; message: string; code: string };

function errOf(body: any, status: number, fallback: string): { message: string; code: string } {
  const e = body?.error;
  const code = typeof e === "string" ? e : String(e?.code || body?.errorCode || body?.code || "");
  const message = String((typeof e === "object" && e?.message) || body?.message || body?.msg || fallback || `HTTP ${status}`);
  return { message, code };
}

export async function raw<T = any>(path: string, init: RequestInit = {}): Promise<Raw<T>> {
  let res: Response;
  try { res = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init }); }
  catch (e) { return { status: 0, ok: false, body: null as T, message: `连不上 daemon：${(e as Error)?.message || e}`, code: "NETWORK" }; }
  const text = await res.text().catch(() => "");
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { message: text.slice(0, 300) }; }
  if (!res.ok) { const e = errOf(body, res.status, res.statusText); return { status: res.status, ok: false, body, ...e }; }
  return { status: res.status, ok: true, body, message: "", code: "" };
}

export const rawGet = <T = any>(path: string) => raw<T>(path);
export const rawPost = <T = any>(path: string, body: unknown) =>
  raw<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });

/** 幂等键：同 api.ts mutationId 的退路（非安全上下文没有 randomUUID） */
export function randomKey(): string {
  try { if (typeof crypto?.randomUUID === "function") return `${Date.now()}-${crypto.randomUUID()}`; } catch { /* 非安全上下文 */ }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}
