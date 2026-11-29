// 输入框图片的准备流水线：旧 web/composer-images.js 移植（类型白名单 → HEIC 交给 daemon 转 jpeg → 超限缩成最长边 1920 的 jpeg）。
// 为什么前端必须收口：会话附件最终落 Runner blob，上限 8MiB；手机截图动辄 6MB 起，原样发出去用户白等一次上传才被拒。
// 前端这层是体验，后端 chat-images.ts 的校验与 blob 上限才是保证。上限数字与旧 web / chat-images.ts 同值。
export const IMG_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const IMG_MAX = 6;
export const IMG_BYTES = 5 * 1024 * 1024;
export const IMG_TOTAL = 12 * 1024 * 1024;
export const IMG_SOURCE_BYTES = 20 * 1024 * 1024;
export type ComposerImage = { media_type: string; data: string; size: number };
/** 一句话 = [中文模板, ...参数]：交给 i18n 的 t(...said) 翻（这里不引 i18n，纯逻辑测试才跑得起来）。空数组 = 没话说 */
export type Said = [] | [string, ...Array<string | number>];
export type ImageResult = { ok: true; image: ComposerImage; note?: Said } | { ok: false; msg: Said };
const mb = (n: number) => `${(n / 1048576).toFixed(1)}MB`;

export const isHeic = (f: { type: string; name?: string }) => /^image\/hei[cf]/.test(f.type) || /\.hei[cf]$/i.test(f.name || "");
/** 先判类型和原图大小（纯逻辑，有单测）：不收的当场说清楚，不静默丢 */
export function precheckImage(f: { type: string; name?: string; size: number }): Said {
  if (!isHeic(f) && !IMG_TYPES.includes(f.type)) return ["只支持 PNG / JPEG / WebP / GIF / HEIC"];
  if (f.size > IMG_SOURCE_BYTES) return ["图片太大（{0}），先压缩一下", mb(f.size)];
  return [];
}
/** 张数 / 合计上限：放在异步准备之后判，并发粘几张也不会越界 */
export function imageFits(list: ComposerImage[], size: number): Said {
  if (list.length >= IMG_MAX) return ["一条消息最多 {0} 张图", IMG_MAX];
  if (list.reduce((n, i) => n + (i.size || 0), 0) + size > IMG_TOTAL) return ["图片合计不能超过 {0}，少发几张", mb(IMG_TOTAL)];
  return [];
}

const toBase64 = (blob: Blob) => new Promise<string>((res, rej) => {
  const rd = new FileReader();
  rd.onload = () => res(String(rd.result).split(",")[1] || "");
  rd.onerror = () => rej(rd.error || new Error("读取失败"));
  rd.readAsDataURL(blob);
});

/** GIF 不碰——重编码会把动图拍成一张静图，那不是压缩，是换了张图 */
async function shrink(blob: Blob, type: string): Promise<Blob | null> {
  if (type === "image/gif") return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const el = new Image(); el.onload = () => res(el); el.onerror = () => rej(new Error("解码失败")); el.src = url; });
    const scale = Math.min(1, 1920 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    for (const q of [0.85, 0.7]) {
      const out = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", q));
      if (out && out.size <= IMG_BYTES) return out;
    }
    return null;
  } catch { return null; } finally { URL.revokeObjectURL(url); }
}

export async function prepareImage(file: File): Promise<ImageResult> {
  const bad = precheckImage(file);
  if (bad.length) return { ok: false, msg: bad };
  try {
    let blob: Blob = file, type = file.type, note: Said = [];
    if (isHeic(file)) {   // Chromium 解不了 HEIC：丢给 daemon 用 macOS sips 转（与旧 web、皮肤壁纸同一条实现）
      const r = await fetch("/api/chat/convert-heic", { method: "POST", body: file });
      if (!r.ok) return { ok: false, msg: [((await r.json().catch(() => null)) as { msg?: string } | null)?.msg || "HEIC 转换失败"] };
      blob = await r.blob(); type = "image/jpeg";
    }
    if (blob.size > IMG_BYTES) {
      const small = await shrink(blob, type);
      if (!small) return { ok: false, msg: ["单张不能超过 {0}（{1}），先压缩一下", mb(IMG_BYTES), mb(blob.size)] };
      note = ["图片较大（{0}），已压缩后附上", mb(blob.size)];   // 改了内容就明说，不偷偷换掉用户的图
      blob = small; type = "image/jpeg";
    }
    return { ok: true, image: { media_type: type, data: await toBase64(blob), size: blob.size }, ...(note.length ? { note } : {}) };
  } catch (e) { return { ok: false, msg: ["读取图片失败：{0}", String(e).slice(0, 80)] }; }
}
