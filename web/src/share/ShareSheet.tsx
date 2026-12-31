// 分享图（W4，移植 旧 web/share-card.js）：抽屉任务页的「分享」点开（work/Drawer.tsx 动态 import 这个文件，不进 main.js）。
// 选择态在浮层左侧：列出这次会话主对话里的问与答，点选切换，默认最近一问一答；打开时对话里已经划选了一段文字，就只分享那一段。
// 右侧：预览（canvas 画好转 PNG）、标题可编辑、四种风格、手机 / 电脑版式、脱敏默认开（本机路径与密钥）、复制 / 下载 / 系统分享。
// 复制要 ClipboardItem + clipboard.write，系统分享要 navigator.canShare({files})——能力不在就不出那个按钮。图片只在本机生成，不上传。
import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Msg } from "../conversation/fold.ts";
import { DialogCloseButton } from "../dialog.tsx";
import { lang, t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { cardKey, defaultPicks, defaultShareTitle, fileName, pickables, rangeFragments, toCard } from "./model.ts";
import { redact } from "./redact.ts";
import { FORMATS, guessFormat, renderCard, THEMES } from "./render.ts";
// 样式 share.css 由 work/Drawer.tsx 静态 import 进 main.css：懒加载 chunk 自己 import 的 CSS 会被 Bun 拆成 chunk-*.css，但没有人去加载它

export type ShareCtx = {
  project?: string; provider?: string;
  messages: Msg[]; omitted?: number;
  /** 点「分享」那一刻页面上的划选（Drawer 在 mousedown 时记下）：落在对话里就只分享这几段 */
  range?: Range | null;
  /** 浮动按钮在懒加载前已提取的正文。 */
  fragments?: NonNullable<ReturnType<typeof rangeFragments>>;
};

const store = { get: (k: string) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* 存不住就只管本次 */ } } };
const canCopy = () => typeof window !== "undefined" && "ClipboardItem" in window && !!navigator.clipboard?.write;

export function ShareSheet({ ctx, onClose }: { ctx: ShareCtx; onClose: () => void }) {
  const list = useMemo(() => pickables(ctx.messages, ctx.omitted || 0), [ctx]);
  const preset = useMemo(() => ctx.fragments ?? rangeFragments(ctx.range || null), [ctx]);
  const [usePreset, setUsePreset] = useState(!!preset);
  const [picked, setPicked] = useState<number[]>(() => defaultPicks(list));
  const [manualTitle, setManualTitle] = useState<string | null>(null);
  const [theme, setTheme] = useState(() => (THEMES[store.get("ownward-share-theme")] ? store.get("ownward-share-theme") : "warm"));
  const [format, setFormat] = useState(() => (FORMATS[store.get("ownward-share-format")] ? store.get("ownward-share-format") : guessFormat()));
  const [redactOn, setRedact] = useState(true);
  const [preview, setImg] = useState<{ key: string; blob: Blob; url: string } | null>(null), [err, setErr] = useState(""), [canShare, setCanShare] = useState(false);
  const seq = useRef(0), dlg = useRef<HTMLDivElement>(null);
  const objectUrlRef = useRef(""), aliveRef = useRef(true);
  const revokeCurrentUrl = () => {
    if (objectUrlRef.current) {
      try { URL.revokeObjectURL(objectUrlRef.current); } catch { /* ignore */ }
      objectUrlRef.current = "";
    }
  };

  const messages = useMemo(() => usePreset && preset ? preset : toCard(list, picked), [usePreset, preset, list, picked]);
  // 只在没有编辑过时跟随选区。手动清空也要保留。
  const title = useMemo(() => manualTitle ?? defaultShareTitle(messages), [manualTitle, messages]);
  const key = JSON.stringify([cardKey(messages), title, theme, format, redactOn, usePreset, picked]);
  // 重画期间不能导出上一版，尤其是切回划选或重新打开脱敏时。
  const img = preview?.key === key ? preview : null;
  useEffect(() => {
    if (!messages.length) { revokeCurrentUrl(); setImg(null); setErr(""); return; }
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      let canvas: HTMLCanvasElement;
      try {
        canvas = renderCard({ theme, format, redact: redactOn, title, project: ctx.project, provider: ctx.provider, messages, date: new Date().toLocaleDateString(lang === "en" ? "en-US" : "zh-CN", { year: "numeric", month: "short", day: "numeric" }) });
      } catch (e) { setErr(t("没画出来：{0}", String((e as Error)?.message || e))); return; }
      canvas.toBlob((blob) => {
        if (!aliveRef.current || mine !== seq.current) return;
        if (!blob) { setErr(t("浏览器没把画布转成图片")); return; }
        setErr("");
        revokeCurrentUrl();
        const nextUrl = URL.createObjectURL(blob);
        objectUrlRef.current = nextUrl;
        setImg({ key, blob, url: nextUrl });
        try { setCanShare(typeof navigator.canShare === "function" && navigator.canShare({ files: [new File([blob], fileName(), { type: "image/png" })] })); } catch { setCanShare(false); }
      }, "image/png");
    }, 200);
    return () => clearTimeout(timer);
  }, [key]);
  useEffect(() => () => {
    aliveRef.current = false;
    seq.current++;
    revokeCurrentUrl();
  }, []);
  useEffect(() => {
    dlg.current?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, []);

  const toggle = (i: number) => setPicked(picked.includes(i) ? picked.filter((x) => x !== i) : [...picked, i].sort((a, b) => a - b));
  const copy = async () => {
    if (!img) return;
    try { await navigator.clipboard.write([new ClipboardItem({ "image/png": img.blob })]); toast(t("图片已复制，可直接粘贴")); }
    catch { toast(t(isSecureContext ? "浏览器没让复制图片，请用「下载 PNG」" : "浏览器不让复制图片（远程访问需 HTTPS），请用「下载 PNG」"), "bad"); }
  };
  const download = () => {
    if (!img) return;
    const a = document.createElement("a"); a.href = img.url; a.download = fileName(); document.body.appendChild(a); a.click(); a.remove();
  };
  const shareNative = async () => {
    if (!img) return;
    const shareTitle = (redactOn ? redact(title) : title).trim();
    try { await navigator.share({ files: [new File([img.blob], fileName(), { type: "image/png" })], title: shareTitle || "Ownward" }); }
    catch (e) { if ((e as Error)?.name !== "AbortError") toast(t("系统分享失败，请用「下载 PNG」"), "bad"); }
  };

  return (
    <div class="nx-overlay nx-share-ov" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dlg} tabIndex={-1} class="nx-share" role="dialog" aria-modal="true" aria-label={t("分享图片")}>
        <div class="nx-picker-h"><b>{t("分享图片")}</b><span class="nx-dim">{t("图片只在本机生成，不会上传")}</span><span class="nx-spacer" />
          <DialogCloseButton onClick={onClose} /></div>
        <div class="nx-share-body">
          <div class="nx-share-pick" aria-label={t("选择消息")}>
            {usePreset && preset ? (
              <>
                <div class="nx-pane-sec">{t("只分享你划选的 {0} 段", preset.length)}</div>
                {preset.map((f, k) => <div key={k} class="nx-share-msg" data-role={f.role} data-picked={f.partial ? "partial" : "true"}><span class="nx-share-who">{t(f.role === "user" ? "我" : "agent")}</span><span class="nx-share-txt">{f.text}</span></div>)}
                <button type="button" class="nx-btn sm ghost" onClick={() => setUsePreset(false)}>{t("改成点选消息")}</button>
              </>
            ) : (
              <>
                <div class="nx-pane-sec">{picked.length ? t("已选 {0} 条", picked.length) : t("点选消息")}
                  <span class="nx-spacer" />{picked.length > 0 && <button type="button" class="nx-btn sm ghost" onClick={() => setPicked([])}>{t("全不选")}</button>}</div>
                {!list.length && <div class="nx-dim">{t("这个会话还没有能分享的问答")}</div>}
                {list.map((m) => (
                  <button key={m.i} type="button" class="nx-share-msg" data-role={m.role} data-picked={picked.includes(m.i) ? "true" : "false"} aria-pressed={picked.includes(m.i)} onClick={() => toggle(m.i)}>
                    <span class="nx-share-who">{t(m.role === "user" ? "我" : "agent")}</span>
                    <span class="nx-share-txt">{m.text.slice(0, 220)}{m.text.length > 220 ? "…" : ""}</span>
                  </button>
                ))}
                {preset && <button type="button" class="nx-btn sm ghost" onClick={() => setUsePreset(true)}>{t("回到划选的那段")}</button>}
              </>
            )}
          </div>
          <div class="nx-share-preview" data-format={format}>
            {err ? <div class="nx-state" data-state="error">{err}</div> : !messages.length ? <div class="nx-state">{t("左边选几条消息")}</div> : img ? <img src={img.url} alt={t("分享图片预览")} /> : <div class="nx-state" data-state="loading">{t("正在生成…")}</div>}
          </div>
          <div class="nx-share-side">
            <label class="nx-f-label" for="nx-share-title">{t("标题")}</label>
            <input id="nx-share-title" class="nx-search" type="text" maxLength={120} value={title} placeholder={t("给这张图起个标题（可留空）")} onInput={(e) => setManualTitle((e.target as HTMLInputElement).value)} />
            <div class="nx-f-label">{t("风格")}</div>
            <div class="nx-share-themes" role="radiogroup" aria-label={t("风格")}>
              {Object.entries(THEMES).map(([k, v]) => <button key={k} type="button" role="radio" aria-checked={theme === k} data-on={theme === k ? "true" : undefined} class="nx-share-theme" title={t(v.label)} style={`background:${v.paper};color:${v.accent}`} onClick={() => { setTheme(k); store.set("ownward-share-theme", k); }}>Aa</button>)}
            </div>
            <div class="nx-f-label">{t("版式")}</div>
            <div class="nx-segctl" role="radiogroup" aria-label={t("版式")}>
              {Object.entries(FORMATS).map(([k, v]) => <button key={k} type="button" role="radio" aria-checked={format === k} data-on={format === k ? "true" : undefined} onClick={() => { setFormat(k); store.set("ownward-share-format", k); }}>{t(v.label)}</button>)}
            </div>
            <label class="nx-check-l"><input type="checkbox" checked={redactOn} onChange={(e) => setRedact((e.target as HTMLInputElement).checked)} /> {t("隐去本机路径和密钥")}</label>
            {!redactOn && <div class="nx-dim">{t("关掉后路径和密钥会原样画进图里，分享出去收不回来")}</div>}
            <div class="nx-pane-acts">
              {canCopy() && <button type="button" class="nx-btn primary" disabled={!img} onClick={() => void copy()}>{t("复制图片")}</button>}
              <button type="button" class={`nx-btn ${canCopy() ? "" : "primary"}`} disabled={!img} onClick={download}>{t("下载 PNG")}</button>
              {canShare && <button type="button" class="nx-btn" disabled={!img} onClick={() => void shareNative()}>{t("分享…")}</button>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

let host: HTMLDivElement | null = null;
/** 打开分享浮层：挂在 body 上一个独立的根（不进 App 树，Drawer 卸了也不影响）；再点一次换成新的上下文 */
export function openShare(ctx: ShareCtx) {
  closeShare();
  host = document.createElement("div");
  host.className = "nx-share-host";
  document.body.appendChild(host);
  render(<ShareSheet ctx={ctx} onClose={closeShare} />, host);
}
export function closeShare() {
  if (!host) return;
  render(null, host); host.remove(); host = null;
}
