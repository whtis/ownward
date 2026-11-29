// 皮肤预应用：复刻 web/index.html 顶部那段内联脚本——只回放 skin.js 存下的缓存（ownward-skin-boot），
// 首屏绘制前恢复 data-theme / --accent / 壁纸，避免闪原生色。皮肤的编辑与校验仍在旧 web 的 skin.js。
// 校验规则必须和旧脚本逐字一致：壁纸只放行渐变和 /skin-asset/<sha>.<ext>（用户自定义皮肤资产），
// 其余一律不写进 CSS 变量（缓存在 localStorage，谁都能改，不能让它变成 CSS 注入口）。

type SkinBoot = {
  mode?: string; accent?: string; accent2?: string; wp?: string;
  intensity?: string; look?: string; themeColor?: string;
};

const HEX = /^#[0-9a-fA-F]{6}$/;
const WALLPAPER = /^(linear|radial|conic)-gradient\([^;{}<>]*\)$|^url\("\/skin-asset\/[a-f0-9]{16,64}\.(webp|jpe?g|png)"\)$/;

export function applySkinBoot(doc: Document = document) {
  try {
    const raw = localStorage.getItem("ownward-skin-boot");
    const b = JSON.parse(raw || "null") as SkinBoot | null;
    const d = doc.documentElement;
    if (!b) { if (localStorage.getItem("ownward-theme") === "light") d.dataset.theme = "light"; return; }
    if (b.mode === "light") d.dataset.theme = "light"; else delete d.dataset.theme;
    if (HEX.test(b.accent || "")) d.style.setProperty("--accent", b.accent!);
    if (HEX.test(b.accent2 || "")) d.style.setProperty("--accent-2", b.accent2!);
    if (b.wp && WALLPAPER.test(b.wp)) {
      d.dataset.wp = "1";
      d.dataset.wpIntensity = ["subtle", "normal", "vivid"].includes(b.intensity || "") ? b.intensity : "normal";
      d.style.setProperty("--wp-image", b.wp);
    }
    if (["pixel", "win98", "ink"].includes(b.look || "")) d.dataset.look = b.look;
    if (HEX.test(b.themeColor || "")) doc.getElementById("meta-theme")?.setAttribute("content", b.themeColor!);
  } catch { /* 缓存坏了 / 隐私模式读不了 localStorage：走原生 */ }
}
