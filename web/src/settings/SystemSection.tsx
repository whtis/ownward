// 引擎与安全（系统 · 少碰）：各家 Provider 启用与否（/api/providers/catalog 的 enabled，同派发表单那张能力表）+ providers / 后台 AI 命令路径 /
// architecture / dashboard 的字段。2026-11-09 重排：「用哪个模型」全搬去「模型」节，这一节只剩改错了会让 Ownward 起不来或越权的项，整节标高风险。
// providers 的 version、architecture 的 sessionRunner* 在 schema 里是 internal（安全边界），界面上不出。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { caps, PROVIDERS, providerEnabled, refreshCatalog } from "../new/catalog.ts";
import { Blocks } from "./ControlFields.tsx";
import { Dot } from "./bits.tsx";

/** 没启用 / 没登录时该去哪：Ownward 不替你登录这些 CLI，只指路 */
const LOGIN_HINT: Record<string, string> = {
  claude: "在终端运行 claude 登录（Claude Code CLI）",
  codex: "在终端运行 codex login",
  codebuddy: "在终端运行 codebuddy 登录",
  agy: "在终端运行 agy 登录",
  pi: "在终端运行 pi auth login 登录",
};

function Providers() {
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => { void refreshCatalog(); }, []);
  const c = caps.value;
  const doRefresh = async () => {
    setRefreshing(true);
    try { await refreshCatalog(true); } finally { setRefreshing(false); }
  };
  return (
    <div class="nx-set-rows">
      {PROVIDERS.map((p) => {
        const on = providerEnabled(c, p), cap = c.caps[p], src = c.sources?.[p];
        return (
          <div class="nx-set-row" key={p}>
            <Dot tone={on ? "ok" : "hollow"} /><b>{cap?.label || p}</b>
            <span class="nx-dim">{on ? t("已启用 · {0} 个模型", cap?.models.length || 0) : t("未启用")}</span>
            {on && src?.source && <span class="nx-dim mono">{src.source}</span>}
            {!on && <span class="nx-dim">{t(LOGIN_HINT[p] || "")}</span>}
          </div>
        );
      })}
      <div class="nx-set-row">
        <span class="nx-dim">{t("模型目录来源：{0}", c.source === "builtin" ? t("内置兜底表（服务端目录没拉到）") : c.source)}</span>
        <button type="button" class="nx-btn sm ghost" disabled={refreshing} onClick={() => void doRefresh()}>
          {t(refreshing ? "正在从 CLI 刷新…" : "刷新模型目录")}
        </button>
      </div>
    </div>
  );
}

export function SystemSection() {
  return <>
    <p class="nx-set-lead" data-risk="high">{t("这一节的每一项都是高风险：改错了 Ownward 可能起不来、调不到引擎，或者让 agent 拿到更大的权限。批准时要逐项确认。")}</p>
    <Blocks sec="system" slots={{ providers: <Providers /> }} />
  </>;
}
