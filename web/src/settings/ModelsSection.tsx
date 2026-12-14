// 设置 → 模型：顶部显示各家 CLI 实时探测到的模型目录概况并提供手动刷新，正文按 placement.ts 渲染各功能块；
// 当侧边栏底部的 ActiveEnginePill 切换了全局活跃引擎时，同步拉取最新快照与 sourceDigest，避免两边视图脱节。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { caps, refreshCatalog } from "../new/catalog.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { Blocks } from "./ControlFields.tsx";
import { loadControl, snap } from "./control-store.ts";
import { catalogSummaryItems } from "./model-options.ts";

export function ModelsSection() {
  const [refreshing, setRefreshing] = useState(false);
  const liveActive = daemonState.value?.activeEngine;

  useEffect(() => {
    if (!liveActive || !snap.value) return;
    const cur = (snap.value.effective as { activeEngine?: { provider?: unknown; model?: unknown; effort?: unknown } } | undefined)?.activeEngine;
    if (!cur) return;
    if (
      String(cur.provider || "") !== String(liveActive.provider || "")
      || String(cur.model || "") !== String(liveActive.model || "")
      || String(cur.effort || "") !== String(liveActive.effort || "")
    ) {
      void loadControl(true);
    }
  }, [liveActive?.provider, liveActive?.model, liveActive?.effort]);

  const onRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const ok = await refreshCatalog(true);
      toast(ok ? t("已刷新模型目录") : t("刷新模型目录失败"), ok ? "info" : "bad");
    } finally {
      setRefreshing(false);
    }
  };

  const c = caps.value;
  const items = catalogSummaryItems(c);
  const summary = c.source === "builtin"
    ? t("正在探测本机 CLI 模型目录…")
    : items.length
      ? items.map((x) => (x.unavailable ? t("{0} 暂不可用", x.label) : `${x.label} ${x.count}`)).join(" · ")
      : t("未检测到已启用的引擎");

  return (
    <>
      <div class="nx-set-modelref" data-catalog-bar="true">
        <span>{t("实时模型目录")}：<b class="mono">{summary}</b></span>
        <button type="button" class="nx-btn sm ghost" data-act="refresh-catalog" disabled={refreshing} onClick={() => void onRefresh()}>
          {refreshing ? t("正在刷新…") : t("刷新模型目录")}
        </button>
      </div>
      <Blocks sec="models" />
    </>
  );
}
