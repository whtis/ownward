// 引擎与安全（系统 · 少碰）：各家 Provider 启用与否（/api/providers/catalog 的 enabled，同派发表单那张能力表）+ providers / 后台 AI 命令路径 /
// architecture / dashboard 的字段。2026-11-09 重排：「用哪个模型」全搬去「模型」节，这一节只剩改错了会让 Ownward 起不来或越权的项，整节标高风险。
// 引擎状态和适配器版本直接取正在运行的 Runner。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { caps, PROVIDERS, providerEnabled, refreshCatalog } from "../new/catalog.ts";
import { Blocks } from "./ControlFields.tsx";
import { refreshLoadedSettings, loadedSettings } from "./effects.ts";
import { snap } from "./control-store.ts";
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
  useEffect(() => { void refreshCatalog(); void refreshLoadedSettings(); }, []);
  const c = caps.value, runtime = loadedSettings.value?.runner;
  const installed = snap.value?.detectedClis;
  const doRefresh = async () => {
    setRefreshing(true);
    try { await Promise.all([refreshCatalog(true), refreshLoadedSettings()]); } finally { setRefreshing(false); }
  };
  return (
    <div class="nx-set-rows">
      {PROVIDERS.map((p) => {
        const live = runtime?.providers?.find(x => x.id === p);
        const on = providerEnabled(c, p), cap = c.caps[p], src = c.sources?.[p];
        return (
          <div class="nx-set-row" key={p}>
            <Dot tone={live?.state === "ready" ? "ok" : "hollow"} /><b>{cap?.label || p}</b>
            <span class="nx-dim">{on ? t("已启用 · {0} 个模型", cap?.models.length || 0) : t("未启用")}</span>
            {typeof installed?.[p]?.installed === "boolean" && <span class="nx-dim">{installed[p]?.installed ? t("已安装") : t("未检测到 CLI")}</span>}
            <span class="nx-dim">{live ? (live.state === "ready" ? t("已加载 · 适配器 {0}", live.version) : t("引擎异常")) : runtime?.ok ? t("未加载") : t("加载状态未知")}</span>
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

function DeploymentInfo() {
  const config = snap.value?.effective as { prerelease?: { enabled?: boolean }; connectors?: { lark?: { eventKeys?: unknown[] } } } | undefined;
  if (!config) return null;
  return <div class="nx-set-rows">
    <div class="nx-set-row">{config.prerelease?.enabled ? t("已启用预发布隔离") : t("未启用预发布隔离")}</div>
    <div class="nx-set-row">{t("飞书订阅事件类型 · {0} 项", config.connectors?.lark?.eventKeys?.length ?? 0)}</div>
  </div>;
}

export function SystemSection() {
  return <>
    <p class="nx-set-lead" data-risk="high">{t("保存后，模型探测或后台任务可能立即运行新命令。会话引擎需重载后才使用新启动配置。")}</p>
    <Blocks sec="system" slots={{ providers: <Providers /> }} />
    <details class="nx-set-details"><summary>{t("部署信息（只读）")}</summary>
      <DeploymentInfo />
    </details>
  </>;
}
