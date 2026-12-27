// 通用：称呼与时区（控制面字段）+ 语言 + 外观模式与皮肤（实色工作台色板 + 跟随系统明暗 + 自定义图片皮肤）。
import { useEffect, useRef, useState } from "preact/hooks";
import { isRemoteSession } from "../desktop-bridge.ts";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { askConfirm } from "./Confirm.tsx";
import { AboutSection } from "./AboutSection.tsx";
import { Blocks, ControlFields } from "./ControlFields.tsx";
import { readLangPref, switchLang, type LangPref } from "./lang.ts";
import {
  activeSkinId, applySkin, BUILTIN_SKINS, customToSkin, HEX, INTENSITIES, normIntensity,
  pairedSkins, paletteFromPixels, readAppearanceMode, systemPrefersLight, tuneAccent, wpImage,
  type AppearanceMode, type Intensity, type Skin,
} from "./skin-model.ts";
import type { CustomSkin } from "./types.ts";

const INT_LABEL: Record<Intensity, string> = { subtle: "含蓄", normal: "标准", vivid: "浓郁" };
const MODE_LABEL: Record<AppearanceMode, string> = { auto: "跟随系统", light: "浅色", dark: "深色" };

function readIntensity(): Intensity { try { return normIntensity(localStorage.getItem("ownward-skin-intensity")); } catch { return "normal"; } }

function SkinCard({ s, on, paired, onPick, onDelete }: { s: Skin; on: boolean; paired?: boolean; onPick: () => void; onDelete?: () => void }) {
  const wp = wpImage(s), light = s.mode === "light";
  const rail = s.preview?.rail || (light ? "#ece9e2" : "#0c0d0f");
  const stage = s.preview?.stage || (light ? "#f5f3ee" : "#0f1012");
  const card = s.preview?.card || (light ? "#ffffff" : "#1a1c20");
  return (
    <div class="nx-set-skin" data-on={on ? "true" : undefined} data-paired={paired && !on ? "true" : undefined}>
      <button type="button" class="nx-set-skin-pick" aria-pressed={on} onClick={onPick} title={s.desc ? `${t(s.name)} · ${t(s.desc)}` : t(s.name)}>
        <span class="nx-set-skin-prev" style={{ background: wp ? `linear-gradient(#00000018,#00000018),${wp},${rail}` : rail }}>
          <span class="nx-set-skin-stage" style={{ background: wp ? (light ? "#ffffffdf" : "#12161edf") : stage, boxShadow: light ? "0 0 0 1px #00000012" : "0 0 0 1px #ffffff22" }}>
            <span class="nx-set-skin-card" style={{ background: card, boxShadow: light ? "0 0 0 1px #00000014" : "0 0 0 1px #ffffff24" }} />
          </span>
          <span class="nx-set-skin-dots"><i style={{ background: HEX.test(s.accent) ? s.accent : "" }} /></span>
        </span>
        <span class="nx-set-skin-meta">
          <span class="nx-set-skin-name">{t(s.name)}</span>
          <span class="nx-set-skin-tag">{t(light ? "浅" : "深")}</span>
        </span>
        {s.desc && <span class="nx-set-skin-desc">{t(s.desc)}</span>}
      </button>
      {onDelete && <button type="button" class="nx-set-skin-del" title={t("删除")} aria-label={t("删除皮肤 {0}", s.name)} onClick={onDelete}>✕</button>}
    </div>
  );
}

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error(t("图片解码失败"))); img.src = URL.createObjectURL(blob); });
}

async function skinFromFile(file: File): Promise<{ ok: true; skin: CustomSkin } | { ok: false; msg: string }> {
  const heic = /^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name);
  if (!heic && !/^image\/(png|jpeg|webp)$/.test(file.type)) return { ok: false, msg: t("只支持 JPEG / PNG / WebP / HEIC") };
  if (file.size > 20 * 1024 * 1024) return { ok: false, msg: t("图片太大（>20MB）") };
  let blob: Blob = file;
  if (heic) {
    const r = await fetch("/api/skins/convert-heic", { method: "POST", body: file, credentials: "same-origin" }).catch(() => null);
    if (!r?.ok) return { ok: false, msg: (await r?.json().catch(() => null))?.msg || t("HEIC 转换失败") };
    blob = await r.blob();
  }
  const img = await loadImage(blob);
  const c = document.createElement("canvas"), w = 64, h = Math.max(1, Math.round((img.naturalHeight / img.naturalWidth) * 64) || 64);
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { ok: false, msg: t("浏览器不支持 canvas") };
  ctx.drawImage(img, 0, 0, w, h);
  const pal = paletteFromPixels(ctx.getImageData(0, 0, w, h).data);
  const scale = Math.min(1, 1920 / Math.max(img.naturalWidth, img.naturalHeight)), big = document.createElement("canvas");
  big.width = Math.round(img.naturalWidth * scale); big.height = Math.round(img.naturalHeight * scale);
  big.getContext("2d")?.drawImage(img, 0, 0, big.width, big.height);
  let dataUrl = big.toDataURL("image/webp", 0.82);
  if (!dataUrl.startsWith("data:image/webp")) dataUrl = big.toDataURL("image/jpeg", 0.85);
  URL.revokeObjectURL(img.src);
  const mode = pal.suggestMode;
  const body = {
    name: (file.name.replace(/\.[^.]+$/, "") || t("自定义")).slice(0, 24), mode,
    accent: tuneAccent(pal.accent, mode),
    accent2: pal.accent2 && HEX.test(pal.accent2) ? pal.accent2 : mode === "light" ? "#0d8ebf" : "#47c7f4",
    image: dataUrl,
  };
  const r = await postResult<{ skin: CustomSkin }>("/api/skins", body);
  return r.ok ? { ok: true, skin: r.skin } : { ok: false, msg: r.msg || t("保存失败") };
}

function Skins() {
  const [customs, setCustoms] = useState<Skin[]>([]);
  const [active, setActive] = useState(activeSkinId());
  const [appearance, setAppearance] = useState<AppearanceMode>(readAppearanceMode());
  const [iv, setIv] = useState<Intensity>(readIntensity());
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const load = () => getJSON<CustomSkin[]>("/api/skins").then((l) => { setCustoms(Array.isArray(l) ? l.map(customToSkin) : []); setErr(""); }, (e) => setErr(t("自定义皮肤没拉到：{0}", (e as Error).message)));
  useEffect(() => { void load(); }, []);

  const all = [...BUILTIN_SKINS, ...customs];
  const cur = all.find((s) => s.id === active) || BUILTIN_SKINS[0]!;
  const pair = !cur.custom ? pairedSkins(cur) : null;

  const pickSkin = (s: Skin, intensity: Intensity = iv) => {
    let nextApp: AppearanceMode = appearance;
    if (s.custom) nextApp = s.mode;
    else if (appearance === "auto") {
      const sysMode = systemPrefersLight() ? "light" : "dark";
      if (s.mode !== sysMode) nextApp = s.mode;
    } else {
      nextApp = s.mode;
    }
    applySkin(s, intensity, undefined, undefined, nextApp);
    setActive(activeSkinId());
    setAppearance(nextApp);
    setIv(intensity);
  };

  const switchMode = (m: AppearanceMode) => {
    let base = cur.custom ? BUILTIN_SKINS[0]! : cur;
    if (m === "light" && base.mode !== "light") base = pairedSkins(base).light;
    else if (m === "dark" && base.mode !== "dark") base = pairedSkins(base).dark;
    applySkin(base, iv, undefined, undefined, m);
    setActive(activeSkinId());
    setAppearance(m);
  };

  const del = async (s: Skin) => {
    if (!await askConfirm({ title: t("删除皮肤「{0}」？", s.name), body: t("其他设备上选着它的会退回纸墨"), ok: t("删除"), danger: true })) return;
    const r = await postResult<{ msg?: string }>("/api/skins/delete", { id: s.id });
    toast(r.ok ? (r.msg || t("已删除")) : r.msg, r.ok ? "info" : "bad");
    await load();
    if (active === s.id) pickSkin(BUILTIN_SKINS[0]!);
  };

  const upload = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true); toast(t("处理图片中…"));
    try {
      const r = await skinFromFile(f);
      if (!r.ok) { toast(r.msg, "bad"); return; }
      await load(); pickSkin(customToSkin(r.skin)); toast(t("皮肤「{0}」已生成", r.skin.name));
    } catch (e) { toast(t("生成失败：{0}", (e as Error).message || String(e)), "bad"); }
    finally { setBusy(false); }
  };

  return <>
    <div class="nx-set-inline nx-set-mode-bar">
      <span class="nx-set-mode-lbl">{t("外观模式")}</span>
      <div class="nx-segctl" role="group" aria-label={t("外观模式")}>
        {(["auto", "light", "dark"] as const).map((m) => (
          <button key={m} type="button" data-mode-opt={m} data-on={appearance === m ? "true" : undefined} onClick={() => switchMode(m)}>{t(MODE_LABEL[m])}</button>
        ))}
      </div>
      <span class="nx-dim">{appearance === "auto" ? t("随系统日夜自动切换配对的浅色与深色主题") : t("固定当前明暗，点任意色板可随时切换")}</span>
    </div>
    <div class="nx-set-skins">
      {all.map((s) => (
        <SkinCard
          key={s.id}
          s={s}
          on={s.id === active}
          paired={appearance === "auto" && !!pair && (s.id === pair.light.id || s.id === pair.dark.id)}
          onPick={() => pickSkin(s)}
          onDelete={s.custom ? () => void del(s) : undefined}
        />
      ))}
      <button type="button" class="nx-set-skin-up" disabled={busy} onClick={() => file.current?.click()}>
        <b>{busy ? t("处理中…") : t("上传图片生成皮肤")}</b><span class="nx-dim">{t("自动取色 + 全景壁纸 · JPEG / PNG / WebP / HEIC")}</span>
      </button>
      <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif" hidden onChange={(e) => { const el = e.currentTarget as HTMLInputElement; const f = el.files?.[0]; el.value = ""; void upload(f); }} />
    </div>
    {err && <div class="nx-set-issue">{err}</div>}
    {cur && wpImage(cur) && <div class="nx-set-inline">
      <span>{t("壁纸强度")}</span>
      <div class="nx-segctl">{INTENSITIES.map((v) => <button key={v} type="button" data-on={iv === v ? "true" : undefined} onClick={() => pickSkin(cur, v)}>{t(INT_LABEL[v])}</button>)}</div>
      <span class="nx-dim">{t("越浓郁面板越透，可读性优先选含蓄")}</span>
    </div>}
  </>;
}

function Language() {
  const [pref, setPref] = useState<LangPref>(readLangPref()), [busy, setBusy] = useState(false);
  const remote = isRemoteSession();
  return <>
    <ControlFields place={["general", "lang"]} />
    <p class="nx-dim">{t("保存后，跟随实例语言的浏览器刷新页面生效。")}</p>
    <div class="nx-set-inline">
      <label class="nx-field-inline" for="nx-set-lang">{t("本浏览器语言")}</label>
      <select id="nx-set-lang" class="nx-select" value={pref} disabled={busy} onChange={(e) => { const v = (e.currentTarget as HTMLSelectElement).value as LangPref; setPref(v); setBusy(true); void switchLang(v); }}>
        <option value="auto">{t("跟随实例默认语言")}</option>
        <option value="zh" translate={false}>中文</option>
        <option value="en" translate={false}>English</option>
      </select>
      <span class="nx-dim">{busy ? t("切换中…") : t("仅在本浏览器生效，切换后立即重载")}</span>
    </div>
    <div class="nx-set-inline nx-set-onboard-row">
      <span class="nx-set-mode-lbl">{t("新机引导与导入")}</span>
      <button type="button" class="nx-btn sm" data-act="settings-open-onboarding" onClick={() => navigate({ tab: "roles", item: "onboarding" })}>
        {t("安装 CLI / 导入历史项目记忆…")}
      </button>
      <span class="nx-dim">{remote ? t("扫描远端主机上的 ~/.claude、~/.codex、~/.gemini/antigravity-cli 历史会话并按项目建角沉淀") : t("扫描 ~/.claude、~/.codex、~/.gemini/antigravity-cli 的历史会话并按项目建角沉淀")}</span>
    </div>
  </>;
}

export function GeneralSection() {
  return <>
    <Blocks sec="general" slots={{ lang: <Language />, skin: <Skins /> }} />
    <AboutSection />
  </>;
}
