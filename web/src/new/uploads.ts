// 派发附件里的「文件」（任意类型；图片另走 base64 那条）：先 POST /api/uploads?scope=&name= 落盘，派发时把 scope 交给服务端，
// 服务端把绝对路径拼进任务正文、把目录授权给 agent（同旧 web/composer-files.js）。文件一传就在服务端了，所以本地只记 scope：
// scope 存 localStorage，刷新后还能把「传了没派」的文件认领回来。键与旧 web 分开（next-*），两个前端的草稿不串。
import { signal, type Signal } from "@preact/signals";
import { getJSON, mutationId, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";

export type Upload = { name: string; bytes: number };
export type Uploads = { key: string; scope: string; files: Signal<Upload[]>; uploading: Signal<number> };
const lsKey = (k: string) => `ownward-upload-scope:next-${k}`;

export const isImageFile = (f: { type?: string; name?: string }) =>
  (f.type || "").startsWith("image/") || /\.hei[cf]$/i.test(f.name || "");

export function uploadsFor(key: string): Uploads {
  let scope = "";
  try { scope = localStorage.getItem(lsKey(key)) || ""; } catch { /* 隐私模式：只在本页有效 */ }
  const u: Uploads = { key, scope, files: signal<Upload[]>([]), uploading: signal(0) };
  if (scope) getJSON<{ ok?: boolean; files?: Upload[] }>(`/api/uploads?scope=${encodeURIComponent(scope)}`).then((r) => { if (r?.ok && Array.isArray(r.files)) u.files.value = r.files; }, () => { /* 认领不回来就当没有 */ });
  return u;
}

export async function addUploads(u: Uploads, list: File[]) {
  if (!list.length) return;
  if (!u.scope) { u.scope = `draft-${mutationId()}`; try { localStorage.setItem(lsKey(u.key), u.scope); } catch { /* */ } }
  u.uploading.value += list.length;
  for (const f of list) {
    // 逐个传：一个失败不影响其余，且每个都能说出自己的原因
    try {
      const r = await fetch(`/api/uploads?scope=${encodeURIComponent(u.scope)}&name=${encodeURIComponent(f.name || "upload")}`, { method: "POST", credentials: "same-origin", body: f, headers: { "Content-Type": "application/octet-stream" } });
      const b = await r.json().catch(() => null) as { ok?: boolean; msg?: string; name?: string; bytes?: number } | null;
      if (!r.ok || !b?.ok) { toast(b?.msg || t("「{0}」上传失败", f.name), "bad"); continue; }
      u.files.value = [...u.files.value.filter((x) => x.name !== b.name), { name: b.name!, bytes: b.bytes || 0 }];
    } catch { toast(t("「{0}」上传失败", f.name), "bad"); }
    finally { u.uploading.value = Math.max(0, u.uploading.value - 1); }
  }
}
export async function removeUpload(u: Uploads, name: string) {
  if (!u.scope) return;
  const r = await postResult("/api/uploads/remove", { scope: u.scope, name });
  if (!r.ok) { toast(t(r.msg || "移除失败"), "bad"); return; }
  u.files.value = u.files.value.filter((x) => x.name !== name);
}
/** 派发成功后：scope 已交给服务端落定，本地忘掉，下次传文件开新草稿 */
export function clearUploads(u: Uploads) {
  u.scope = ""; u.files.value = [];
  try { localStorage.removeItem(lsKey(u.key)); } catch { /* */ }
}
export const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
