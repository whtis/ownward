// 首屏预应用缓存（ownward-skin-boot）：在绘制前恢复 data-theme / data-palette / --accent / 自定义资产壁纸，
// 支持「跟随系统（auto）」实时监听系统深浅色切换，并自动迁移已下线的 V1 渐变/复古皮肤缓存。
type SkinFace = { mode?: string; accent?: string; accent2?: string; themeColor?: string; palette?: string };
type SkinBoot = SkinFace & { wp?: string; intensity?: string; auto?: { light: SkinFace; dark: SkinFace } };

const HEX = /^#[0-9a-fA-F]{6}$/;
const WALLPAPER = /^url\("\/skin-asset\/[a-f0-9]{16,64}\.(webp|jpe?g|png)"\)$/;
const PALETTES = new Set(["slate", "sage", "midnight", "obsidian"]);
const LEGACY_MIGRATION: Record<string, { id: string; boot: SkinBoot }> = {
  daybreak: { id: "slate-light", boot: { mode: "light", accent: "#2563eb", accent2: "#0891b2", wp: "", intensity: "normal", themeColor: "#f7f8fa", palette: "slate" } },
  win98: { id: "slate-light", boot: { mode: "light", accent: "#2563eb", accent2: "#0891b2", wp: "", intensity: "normal", themeColor: "#f7f8fa", palette: "slate" } },
  "ink-light": { id: "slate-light", boot: { mode: "light", accent: "#2563eb", accent2: "#0891b2", wp: "", intensity: "normal", themeColor: "#f7f8fa", palette: "slate" } },
  aurora: { id: "midnight-dark", boot: { mode: "dark", accent: "#58a6ff", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#0d1117", palette: "midnight" } },
  nebula: { id: "midnight-dark", boot: { mode: "dark", accent: "#58a6ff", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#0d1117", palette: "midnight" } },
  ember: { id: "midnight-dark", boot: { mode: "dark", accent: "#58a6ff", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#0d1117", palette: "midnight" } },
  pixel: { id: "midnight-dark", boot: { mode: "dark", accent: "#58a6ff", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#0d1117", palette: "midnight" } },
  "ink-dark": { id: "obsidian-dark", boot: { mode: "dark", accent: "#7aa2f7", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#09090b", palette: "obsidian" } },
};

let boundAuto = false;

function paintFace(doc: Document, f: SkinFace, wp?: string, intensity?: string) {
  const d = doc.documentElement;
  if (f.mode === "light") d.dataset.theme = "light"; else delete d.dataset.theme;
  if (f.palette && PALETTES.has(f.palette)) d.dataset.palette = f.palette; else delete d.dataset.palette;
  delete d.dataset.look;
  if (HEX.test(f.accent || "")) d.style.setProperty("--accent", f.accent!); else d.style.removeProperty("--accent");
  if (HEX.test(f.accent2 || "")) d.style.setProperty("--accent-2", f.accent2!); else d.style.removeProperty("--accent-2");
  if (wp && WALLPAPER.test(wp)) {
    d.dataset.wp = "1";
    d.dataset.wpIntensity = ["subtle", "normal", "vivid"].includes(intensity || "") ? intensity! : "normal";
    d.style.setProperty("--wp-image", wp);
  } else {
    delete d.dataset.wp;
    delete d.dataset.wpIntensity;
    d.style.removeProperty("--wp-image");
  }
  if (HEX.test(f.themeColor || "")) doc.getElementById("meta-theme")?.setAttribute("content", f.themeColor!);
}

export function applySkinBoot(doc: Document = document) {
  try {
    const skinId = localStorage.getItem("ownward-skin") || "";
    let b = JSON.parse(localStorage.getItem("ownward-skin-boot") || "null") as SkinBoot | null;
    const mig = LEGACY_MIGRATION[skinId] || (b?.wp && /^(linear|radial|conic)-gradient\(/.test(b.wp)
      ? (b.mode === "light" ? LEGACY_MIGRATION.daybreak : LEGACY_MIGRATION.aurora)
      : undefined);
    if (mig) {
      b = mig.boot;
      localStorage.setItem("ownward-skin", mig.id);
      localStorage.setItem("ownward-skin-boot", JSON.stringify(b));
      localStorage.setItem("ownward-theme", b.mode === "light" ? "light" : "");
    }
    if (!b) {
      if (localStorage.getItem("ownward-theme") === "light") doc.documentElement.dataset.theme = "light";
      return;
    }
    const sysLight = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)").matches : b.mode === "light";
    const face = b.auto ? (sysLight ? b.auto.light : b.auto.dark) : b;
    paintFace(doc, face, b.auto ? "" : b.wp, b.intensity);
    if (!boundAuto && typeof matchMedia === "function" && doc === (globalThis as { document?: Document }).document) {
      boundAuto = true;
      matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => applySkinBoot(doc));
    }
  } catch { /* 隐私模式读不了 localStorage：走原生 */ }
}
