// 切界面语言：偏好写 localStorage ownward-lang（与旧 web 同键，两个前端切一处两处生效），
// 并上报 /api/ui/lang——服务端生成的内容（任务标题之类）按「最近一次用的界面语言」出，新壳此前没报过（W1a 汇报）。
// 上报不管成没成都重载：语言偏好本来就在浏览器这边，报不上只影响服务端生成内容的语言，失败要说出来但不拦切换。
import { postResult } from "../api.ts";
import { t, shellLang, resolveLang as resolveUiLang } from "../i18n.ts";
import { snap } from "./control-store.ts";
import { toast } from "../state/toast.ts";

export type LangPref = "auto" | "zh" | "en";
const KEY = "ownward-lang";

/** auto 跟随浏览器（同 ../i18n.ts resolveLang：任一首选语言是 zh 就是中文） */
export function resolveLang(pref: LangPref, langs: readonly string[] = navigator.languages?.length ? navigator.languages : [navigator.language || ""]): "zh" | "en" {
  if (pref !== "auto") return pref;
  return langs.some((l) => /^zh\b/i.test(l || "")) ? "zh" : "en";
}
export function readLangPref(): LangPref {
  try { const v = localStorage.getItem(KEY); return v === "zh" || v === "en" ? v : "auto"; } catch { return "auto"; }
}

/** 测试里把 reload 桩掉 */
export const page = { reload: () => location.reload() };

export async function switchLang(pref: LangPref): Promise<void> {
  try { localStorage.setItem(KEY, pref); } catch { /* 隐私模式：本次照样重载，只是记不住 */ }
  const lang = resolveUiLang(pref, String(snap.value?.effective.lang ?? shellLang), navigator.languages?.length ? navigator.languages : [navigator.language || ""]);
  const r = await postResult("/api/ui/lang", { lang });
  if (!r.ok) { toast(t("界面语言没报给 daemon：{0}（服务端生成的内容可能还是原语言）", r.msg), "bad"); await new Promise((res) => setTimeout(res, 1_200)); }
  page.reload();
}
