// 皮肤的纯逻辑（搬自 旧 web/skin.js）：内置皮肤表、壁纸值、首屏缓存记录、取色、accent 可读性收口。
// 缓存 ownward-skin-boot 的格式必须和 ../skin.ts applySkinBoot 读的逐字段一致（有单测「写进去 boot 读得回来」）：
// { mode, accent, accent2, wp, intensity, themeColor, look }——两个前端共用同一份 localStorage，任何一边改格式另一边就闪原生色。
import type { CustomSkin } from "./types.ts";

export type Intensity = "subtle" | "normal" | "vivid";
export type Look = "pixel" | "win98" | "ink";
export interface Skin { id: string; name: string; mode: "dark" | "light"; accent: string; accent2: string; gradient?: string; look?: Look; asset?: string; custom?: boolean }

export const SKIN_GRADIENTS: Record<string, string> = {
  aurora: "linear-gradient(135deg, #0b1a2e 0%, #123a4e 34%, #1c5f57 62%, #7db8a0 100%)",
  nebula: "linear-gradient(140deg, #150f2e 0%, #2d1b53 40%, #6f3573 74%, #c96f8e 100%)",
  ember: "linear-gradient(150deg, #1c1210 0%, #3d1f1a 42%, #7a3b24 72%, #d98e4a 100%)",
  daybreak: "linear-gradient(135deg, #dfe9f5 0%, #cfe0f2 38%, #f2d9c8 74%, #f7c9a8 100%)",
  teal: "linear-gradient(#008080, #008080)",
  pixelnight: "linear-gradient(180deg, #0b0b2a 0%, #0b0b2a 28%, #1d1d4e 28%, #1d1d4e 52%, #3a2a5e 52%, #3a2a5e 72%, #6a3a6e 72%, #6a3a6e 86%, #b8586a 86%, #b8586a 100%)",
};
// id 不改：localStorage 里存的是 id（native-light / native-dark = 纸墨 / 石墨）
export const BUILTIN_SKINS: Skin[] = [
  { id: "native-dark", name: "石墨", mode: "dark", accent: "#6ea3f0", accent2: "#4fb3d9" },
  { id: "native-light", name: "纸墨", mode: "light", accent: "#176fc1", accent2: "#0d8ebf" },
  { id: "ink-dark", name: "墨 · 暗", mode: "dark", accent: "#5cd5e8", accent2: "#92c8d8", look: "ink" },
  { id: "ink-light", name: "墨 · 亮", mode: "light", accent: "#0e7f95", accent2: "#3ec1d6", look: "ink" },
  { id: "aurora", name: "极光", mode: "dark", accent: "#5fd0a7", accent2: "#63a8ff", gradient: "aurora" },
  { id: "nebula", name: "星云", mode: "dark", accent: "#b58cff", accent2: "#e08bb1", gradient: "nebula" },
  { id: "ember", name: "余烬", mode: "dark", accent: "#f09c5c", accent2: "#e0725c", gradient: "ember" },
  { id: "daybreak", name: "破晓", mode: "light", accent: "#c2622e", accent2: "#2e7dc2", gradient: "daybreak" },
  { id: "pixel", name: "像素夜 ▓", mode: "dark", accent: "#5dd35d", accent2: "#f7d354", gradient: "pixelnight", look: "pixel" },
  { id: "win98", name: "Win98", mode: "light", accent: "#000080", accent2: "#008080", gradient: "teal", look: "win98" },
];
export const LOOKS: readonly Look[] = ["pixel", "win98", "ink"];
export const INTENSITIES: readonly Intensity[] = ["subtle", "normal", "vivid"];
export const HEX = /^#[0-9a-fA-F]{6}$/;
const ASSET_RE = /^[a-f0-9]{16,64}\.(webp|jpe?g|png)$/;

export const customToSkin = (c: CustomSkin): Skin => ({ id: c.id, name: c.name, mode: c.mode === "light" ? "light" : "dark", accent: c.accent, accent2: c.accent2, asset: c.asset, custom: true });

/** 皮肤 → --wp-image 的值：只可能是内置渐变常量或校验过的资产 url，不接受任意字符串 */
export function wpImage(s: Pick<Skin, "gradient" | "asset">): string | null {
  if (s.gradient && SKIN_GRADIENTS[s.gradient]) return SKIN_GRADIENTS[s.gradient]!;
  if (s.asset && ASSET_RE.test(s.asset)) return `url("/skin-asset/${s.asset}")`;
  return null;
}
/** 状态栏 / 标题栏色跟底色走（纸墨 #f5f3ee、石墨 #0f1012；墨系纯白 / 纯黑） */
export function themeColorOf(s: Pick<Skin, "mode" | "look">): string {
  const light = s.mode === "light";
  return s.look === "ink" ? (light ? "#ffffff" : "#0a0a0a") : light ? "#f5f3ee" : "#0f1012";
}
export const normIntensity = (v: unknown): Intensity => (INTENSITIES.includes(v as Intensity) ? (v as Intensity) : "normal");

export interface SkinBootRecord { mode: "dark" | "light"; accent: string; accent2: string; wp: string; intensity: Intensity; themeColor: string; look: string }
/** 首屏预应用缓存：旧 web/skin.js applySkin 写的那一份，字段与顺序照抄 */
export function skinBootRecord(s: Skin, intensity: unknown): SkinBootRecord {
  const mode = s.mode === "light" ? "light" : "dark";
  return { mode, accent: s.accent, accent2: s.accent2, wp: wpImage(s) || "", intensity: normIntensity(intensity), themeColor: themeColorOf(s), look: s.look || "" };
}

type Store = Pick<Storage, "setItem">;
type DocLike = { documentElement: { dataset: DOMStringMap; style: { setProperty(k: string, v: string): void; removeProperty(k: string): unknown } }; getElementById(id: string): { setAttribute(k: string, v: string): void } | null };

/** 应用皮肤（同 旧 web/skin.js applySkin）：改 <html> 的 data-theme / --accent / 壁纸 / look，写四个 localStorage 键 */
export function applySkin(s: Skin, intensity: unknown, doc: DocLike = document as unknown as DocLike, store: Store = localStorage) {
  const d = doc.documentElement, rec = skinBootRecord(s, intensity);
  d.dataset.theme = rec.mode === "light" ? "light" : "";
  d.style.setProperty("--accent", HEX.test(s.accent) ? s.accent : "");
  d.style.setProperty("--accent-2", HEX.test(s.accent2) ? s.accent2 : "");
  if (s.look && LOOKS.includes(s.look)) d.dataset.look = s.look; else delete d.dataset.look;
  if (rec.wp) { d.dataset.wp = "1"; d.dataset.wpIntensity = rec.intensity; d.style.setProperty("--wp-image", rec.wp); }
  else { delete d.dataset.wp; delete d.dataset.wpIntensity; d.style.removeProperty("--wp-image"); }
  doc.getElementById("meta-theme")?.setAttribute("content", rec.themeColor);
  try {
    store.setItem("ownward-skin", s.id);
    store.setItem("ownward-skin-intensity", rec.intensity);
    store.setItem("ownward-skin-boot", JSON.stringify(rec));
    store.setItem("ownward-theme", rec.mode === "light" ? "light" : "");   // 兼容旧键（strategy 页等）
  } catch { /* 隐私模式存不住：本次生效，刷新回原生 */ }
  return rec;
}

/** 当前选的皮肤 id：没选过就是纸墨（同旧 Skin.activeId 的缺省） */
export function activeSkinId(store: Pick<Storage, "getItem"> = localStorage): string {
  try { return store.getItem("ownward-skin") || "native-light"; } catch { return "native-light"; }
}

/* ---- 取色（纯计算部分：像素数组 → 调色板） ---- */
/** 直方图分桶取色（RGB 每通道 4bit）：按 占比×饱和度×明度适中 评分选 accent；secondary 取色相差足够大的次优桶 */
export function paletteFromPixels(px: ArrayLike<number>): { accent: string | null; accent2: string | null; suggestMode: "light" | "dark" } {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let lumSum = 0, lumN = 0;
  for (let i = 0; i + 3 < px.length; i += 4) {
    const r = px[i]!, g = px[i + 1]!, b = px[i + 2]!, a = px[i + 3]!;
    if (a < 200) continue;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b; lumN++;
    if (mx < 28 || mn > 232) continue;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const e = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    e.n++; e.r += r; e.g += g; e.b += b; buckets.set(key, e);
  }
  const scored = [...buckets.values()].map((e) => {
    const r = e.r / e.n, g = e.g / e.n, b = e.b / e.n, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const sat = mx === 0 ? 0 : (mx - mn) / mx, lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const midness = 1 - Math.abs(lum - 0.55) * 1.6;
    return { r, g, b, sat, score: e.n * (0.25 + sat) * Math.max(0.1, midness) };
  }).sort((a, b) => b.score - a.score);
  const toHex = (c: { r: number; g: number; b: number }) => "#" + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const hueOf = (c: { r: number; g: number; b: number }) => Math.atan2(Math.sqrt(3) * (c.g - c.b), 2 * c.r - c.g - c.b);
  const primary = scored[0];
  let secondary: (typeof scored)[number] | null = null;
  if (primary) for (const s of scored.slice(1, 24)) { const dh = Math.abs(hueOf(s) - hueOf(primary)); if (Math.min(dh, Math.PI * 2 - dh) > 0.9 && s.sat > 0.18) { secondary = s; break; } }
  const avgLum = lumN ? lumSum / lumN / 255 : 0.2;
  return { accent: primary ? toHex(primary) : null, accent2: secondary ? toHex(secondary) : null, suggestMode: avgLum > 0.62 ? "light" : "dark" };
}

/** accent 用作按钮底时保证反色字可读：明度极端就往中间收 */
export function tuneAccent(hex: string | null, mode: "light" | "dark"): string {
  if (!HEX.test(hex || "")) return mode === "light" ? "#176fc1" : "#63a8ff";
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex!.slice(i, i + 2), 16)) as [number, number, number];
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  let k = 0;
  if (mode === "dark" && lum < 0.32) k = (0.32 - lum) * 1.6;
  else if (mode === "light" && lum > 0.62) k = (lum - 0.62) * 1.6;
  else return hex!;
  const t = mode === "dark" ? 255 : 0, mix = (v: number) => Math.round(v * (1 - Math.min(0.55, k)) + t * Math.min(0.55, k));
  return "#" + [r, g, b].map((v) => mix(v).toString(16).padStart(2, "0")).join("");
}
