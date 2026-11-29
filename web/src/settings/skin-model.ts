// V4 工作台皮肤模型：
// - 三态外观模式：跟随系统（auto）/ 浅色（light）/ 深色（dark），auto 下昼夜自动切换配对色板；
// - 6 套实色工作台色板（浅：纸墨 / 冷砚 / 松烟；深：石墨 / 深海 / 曜石），强调色严格避开 --attention 琥珀告警色相；
// - 保留自定义图片壁纸皮肤（/skin-asset/<sha>.<ext>）与取色算法，首屏缓存与 ../skin.ts applySkinBoot 严格对齐。
import type { CustomSkin } from "./types.ts";

export type Intensity = "subtle" | "normal" | "vivid";
export type PaletteId = "slate" | "sage" | "midnight" | "obsidian";
export type AppearanceMode = "auto" | "light" | "dark";

export interface SkinPreview {
  rail: string;
  stage: string;
  card: string;
}

export interface Skin {
  id: string;
  name: string;
  desc?: string;
  mode: "dark" | "light";
  accent: string;
  accent2: string;
  palette?: PaletteId;
  pairId?: string;
  themeColor?: string;
  preview?: SkinPreview;
  asset?: string;
  custom?: boolean;
}

export const BUILTIN_SKINS: Skin[] = [
  {
    id: "native-light", name: "纸墨", desc: "温润宣纸暖白", mode: "light",
    accent: "#176fc1", accent2: "#0d8ebf", pairId: "native-dark", themeColor: "#f5f3ee",
    preview: { rail: "#ece9e2", stage: "#f5f3ee", card: "#ffffff" },
  },
  {
    id: "slate-light", name: "冷砚", desc: "现代利落冷灰白", mode: "light", palette: "slate",
    accent: "#2563eb", accent2: "#0891b2", pairId: "midnight-dark", themeColor: "#f7f8fa",
    preview: { rail: "#eef1f5", stage: "#f7f8fa", card: "#ffffff" },
  },
  {
    id: "sage-light", name: "松烟", desc: "低眩光护眼灰绿", mode: "light", palette: "sage",
    accent: "#0e7490", accent2: "#2563eb", pairId: "obsidian-dark", themeColor: "#f2f5f3",
    preview: { rail: "#e7ece9", stage: "#f2f5f3", card: "#ffffff" },
  },
  {
    id: "native-dark", name: "石墨", desc: "中性深灰标准暗色", mode: "dark",
    accent: "#6ea3f0", accent2: "#4fb3d9", pairId: "native-light", themeColor: "#0f1012",
    preview: { rail: "#0c0d0f", stage: "#0f1012", card: "#1a1c20" },
  },
  {
    id: "midnight-dark", name: "深海", desc: "微冷蓝灰编码暗底", mode: "dark", palette: "midnight",
    accent: "#58a6ff", accent2: "#38bdf8", pairId: "slate-light", themeColor: "#0d1117",
    preview: { rail: "#090c10", stage: "#0d1117", card: "#181f2a" },
  },
  {
    id: "obsidian-dark", name: "曜石", desc: "纯净深邃高对比黑", mode: "dark", palette: "obsidian",
    accent: "#7aa2f7", accent2: "#38bdf8", pairId: "sage-light", themeColor: "#09090b",
    preview: { rail: "#050507", stage: "#09090b", card: "#17171c" },
  },
];

export const PALETTES: readonly PaletteId[] = ["slate", "sage", "midnight", "obsidian"];
export const INTENSITIES: readonly Intensity[] = ["subtle", "normal", "vivid"];
export const HEX = /^#[0-9a-fA-F]{6}$/;
const ASSET_RE = /^[a-f0-9]{16,64}\.(webp|jpe?g|png)$/;

export const customToSkin = (c: CustomSkin): Skin => ({
  id: c.id, name: c.name, mode: c.mode === "light" ? "light" : "dark",
  accent: tuneAccent(c.accent, c.mode === "light" ? "light" : "dark"),
  accent2: c.accent2, asset: c.asset, custom: true,
});

/** 皮肤 → --wp-image 的值：仅允许经过哈希文件名校验的自定义资产 url */
export function wpImage(s: Pick<Skin, "asset">): string | null {
  if (s.asset && ASSET_RE.test(s.asset)) return `url("/skin-asset/${s.asset}")`;
  return null;
}

export function themeColorOf(s: Pick<Skin, "mode" | "themeColor" | "palette">): string {
  if (s.themeColor && HEX.test(s.themeColor)) return s.themeColor;
  if (s.palette === "slate") return "#f7f8fa";
  if (s.palette === "sage") return "#f2f5f3";
  if (s.palette === "midnight") return "#0d1117";
  if (s.palette === "obsidian") return "#09090b";
  return s.mode === "light" ? "#f5f3ee" : "#0f1012";
}

export const normIntensity = (v: unknown): Intensity => (INTENSITIES.includes(v as Intensity) ? (v as Intensity) : "normal");
export const normAppearance = (v: unknown): AppearanceMode => (v === "auto" || v === "light" || v === "dark" ? v : "light");

export interface SkinFaceRecord {
  mode: "dark" | "light";
  accent: string;
  accent2: string;
  themeColor: string;
  palette: string;
}

export interface SkinBootRecord extends SkinFaceRecord {
  wp: string;
  intensity: Intensity;
  auto?: { light: SkinFaceRecord; dark: SkinFaceRecord };
}

function faceOf(s: Skin): SkinFaceRecord {
  return {
    mode: s.mode === "light" ? "light" : "dark",
    accent: s.accent,
    accent2: s.accent2,
    themeColor: themeColorOf(s),
    palette: s.palette || "",
  };
}

export function pairedSkins(s: Skin): { light: Skin; dark: Skin } {
  const peer = (s.pairId && BUILTIN_SKINS.find((x) => x.id === s.pairId))
    || BUILTIN_SKINS.find((x) => x.id === (s.mode === "light" ? "native-dark" : "native-light"))!;
  return s.mode === "light" ? { light: s, dark: peer } : { light: peer, dark: s };
}

export function systemPrefersLight(): boolean {
  try { return typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)").matches : true; } catch { return true; }
}

/** 首屏预应用缓存记录 */
export function skinBootRecord(s: Skin, intensity: unknown, appearance: AppearanceMode = s.mode): SkinBootRecord {
  if (appearance === "auto" && !s.custom) {
    const pair = pairedSkins(s);
    const active = systemPrefersLight() ? pair.light : pair.dark;
    const f = faceOf(active);
    return { ...f, wp: "", intensity: normIntensity(intensity), auto: { light: faceOf(pair.light), dark: faceOf(pair.dark) } };
  }
  const f = faceOf(s);
  return { ...f, wp: wpImage(s) || "", intensity: normIntensity(intensity) };
}

type Store = Pick<Storage, "setItem">;
type DocLike = {
  documentElement: { dataset: DOMStringMap; style: { setProperty(k: string, v: string): void; removeProperty(k: string): unknown } };
  getElementById(id: string): { setAttribute(k: string, v: string): void } | null;
};

/** 应用皮肤并写入首屏预热缓存 */
export function applySkin(
  s: Skin,
  intensity: unknown,
  doc: DocLike = document as unknown as DocLike,
  store: Store = localStorage,
  appearance: AppearanceMode = s.mode,
) {
  const effMode: AppearanceMode = s.custom ? s.mode : appearance;
  const d = doc.documentElement;
  const rec = skinBootRecord(s, intensity, effMode);
  d.dataset.theme = rec.mode === "light" ? "light" : "";
  if (rec.palette && PALETTES.includes(rec.palette as PaletteId)) d.dataset.palette = rec.palette; else delete d.dataset.palette;
  delete d.dataset.look;
  d.style.setProperty("--accent", HEX.test(rec.accent) ? rec.accent : "");
  d.style.setProperty("--accent-2", HEX.test(rec.accent2) ? rec.accent2 : "");
  if (rec.wp) { d.dataset.wp = "1"; d.dataset.wpIntensity = rec.intensity; d.style.setProperty("--wp-image", rec.wp); }
  else { delete d.dataset.wp; delete d.dataset.wpIntensity; d.style.removeProperty("--wp-image"); }
  doc.getElementById("meta-theme")?.setAttribute("content", rec.themeColor);
  const resolvedId = effMode === "auto" && !s.custom ? (rec.mode === "light" ? pairedSkins(s).light.id : pairedSkins(s).dark.id) : s.id;
  try {
    store.setItem("ownward-skin", resolvedId);
    store.setItem("ownward-skin-mode", effMode);
    store.setItem("ownward-skin-intensity", rec.intensity);
    store.setItem("ownward-skin-boot", JSON.stringify(rec));
    store.setItem("ownward-theme", rec.mode === "light" ? "light" : "");
  } catch { /* 隐私模式存不住：本次生效 */ }
  return rec;
}

export function activeSkinId(store: Pick<Storage, "getItem"> = localStorage): string {
  try { return store.getItem("ownward-skin") || "native-light"; } catch { return "native-light"; }
}

export function readAppearanceMode(store: Pick<Storage, "getItem"> = localStorage): AppearanceMode {
  try {
    const m = store.getItem("ownward-skin-mode");
    if (m === "auto" || m === "light" || m === "dark") return m;
    const id = store.getItem("ownward-skin");
    const hit = BUILTIN_SKINS.find((x) => x.id === id);
    return hit ? hit.mode : (store.getItem("ownward-theme") === "light" || !id ? "light" : "dark");
  } catch { return "light"; }
}

/* ---- 取色（纯计算部分：像素数组 → 调色板） ---- */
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

/** accent 用作按钮底时保证反色字可读，且避开 --attention 琥珀橙色域（18°–52°）防止与「需要你」告警撞色 */
export function tuneAccent(hex: string | null, mode: "light" | "dark"): string {
  const fallback = mode === "light" ? "#176fc1" : "#58a6ff";
  if (!HEX.test(hex || "")) return fallback;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex!.slice(i, i + 2), 16)) as [number, number, number];
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d > 28) {
    let hue = 0;
    if (mx === r) hue = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (mx === g) hue = ((b - r) / d + 2) * 60;
    else hue = ((r - g) / d + 4) * 60;
    if (hue >= 18 && hue <= 52) return fallback;
  }
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  let k = 0;
  if (mode === "dark" && lum < 0.32) k = (0.32 - lum) * 1.6;
  else if (mode === "light" && lum > 0.62) k = (lum - 0.62) * 1.6;
  else return hex!;
  const t = mode === "dark" ? 255 : 0, mix = (v: number) => Math.round(v * (1 - Math.min(0.55, k)) + t * Math.min(0.55, k));
  return "#" + [r, g, b].map((v) => mix(v).toString(16).padStart(2, "0")).join("");
}
