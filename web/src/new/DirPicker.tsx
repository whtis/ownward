// 浏览器内目录选择（旧 web openDirPicker）：/api/fs/dirs 列子目录，服务端 realpath 圈死在 architecture.allowedRoots。
// 为什么不弹本机 Finder：远程打开时那个窗口出现在 daemon 那台机器的屏幕上，这边只会挂死。
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, type ApiError } from "../api.ts";
import { DialogCloseButton } from "../dialog.tsx";
import { t } from "../i18n.ts";
import type { FsDirs } from "../types.ts";

export function DirPicker({ start, onPick, onClose }: { start: string | null; onPick: (dir: string) => void; onClose: () => void }) {
  const [d, setD] = useState<FsDirs | null>(null), [err, setErr] = useState(""), [loading, setLoading] = useState(true);
  const dlg = useRef<HTMLDivElement>(null);
  const load = async (path: string | null, fallback = false) => {
    setLoading(true); setErr("");
    let r: FsDirs | null = null, msg = "";
    try { r = await getJSON<FsDirs>(`/api/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`); } catch (e) { msg = (e as ApiError).message; }
    // 打开时带进来的初始路径不可用（手输的 ~/x、失效路径）就退回根视图；浏览途中出错留在原地说原因
    if ((!r || r.ok === false) && fallback && path) return load(null);
    setLoading(false);
    if (!r || r.ok === false) { setErr(r?.msg || msg || t("目录载入失败")); return; }
    setD(r);
  };
  useEffect(() => { dlg.current?.focus({ preventScroll: true }); void load(start, true); }, []);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }; addEventListener("keydown", k, true); return () => removeEventListener("keydown", k, true); }, []);
  return (
    <div class="nx-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dlg} tabIndex={-1} class="nx-picker nx-dirpicker" role="dialog" aria-modal="true" aria-label={t("选择目录")}>
        <div class="nx-picker-h"><b>{t("选择目录")}</b><span class="nx-spacer" /><DialogCloseButton onClick={onClose} /></div>
        <div class="nx-dp-path mono">{d?.path || t("授权根目录")}</div>
        <div class="nx-picker-list">
          {loading ? <div class="nx-state" data-state="loading">{t("载入中…")}</div>
            : err ? <div class="nx-state" data-state="error">{err}</div>
            : !d?.entries.length ? <div class="nx-state">{t("没有子目录——用下面的「选择此目录」")}</div>
            : d.entries.map((e) => (
              <div key={e.path} class="nx-dp-row">
                <button type="button" class="nx-dp-open" onClick={() => void load(e.path)} title={e.path}><span>{e.name}</span>{e.git && <span class="nx-tag mono">git</span>}</button>
                <button type="button" class="nx-btn sm ghost" onClick={() => onPick(e.path)}>{t("选择")}</button>
              </div>
            ))}
          {d?.truncated && <div class="nx-dim nx-picker-none">{t("目录太多只显示前 300 个，继续下钻或手输路径")}</div>}
        </div>
        <div class="nx-picker-f">
          <button type="button" class="nx-btn sm ghost" disabled={!d || d.path === null} onClick={() => void load(d?.parent ?? null)}>{t("上一级")}</button>
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm ghost" onClick={onClose}>{t("取消")}</button>
          <button type="button" class="nx-btn sm primary" disabled={!d?.path} onClick={() => d?.path && onPick(d.path)}>{t("选择此目录")}</button>
        </div>
      </div>
    </div>
  );
}
