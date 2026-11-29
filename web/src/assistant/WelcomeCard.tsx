// 60 秒开箱欢迎引导卡（V4 Phase 5）：
// 当主对话尚无记录时展示本机自动检测到的 CLI 状态，支持零角色一键指定目录开跑、切换主力引擎或查看 Shift 定时。
import { useEffect, useState } from "preact/hooks";
import { getJSON } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";

export function WelcomeCard({ onSamplePrompt }: { onSamplePrompt: (text: string) => void }) {
  const [clis, setClis] = useState<{ id: string; installed: boolean }[]>([]);

  useEffect(() => {
    void getJSON<{ detectedClis?: Record<string, { installed?: boolean }> }>("/api/engine/active")
      .then((res) => {
        const d = res?.detectedClis || {};
        setClis([
          { id: "agy", installed: !!d.agy?.installed },
          { id: "claude", installed: !!d.claude?.installed },
          { id: "codex", installed: !!d.codex?.installed },
        ]);
      })
      .catch(() => {});
  }, []);

  return (
    <div class="nx-welcome-card">
      <div class="nx-welcome-hd">
        <b>{t("开箱即用 · 总管操盘手已就绪")}</b>
        {clis.length > 0 && (
          <div class="nx-welcome-clis">
            {clis.map((c) => (
              <span key={c.id} class="nx-welcome-cli" data-ok={c.installed ? "true" : undefined}>
                {c.installed ? "✓ " : "· "}{c.id}
              </span>
            ))}
          </div>
        )}
      </div>
      <p class="nx-dim">{t("无需预先配置复杂角色：直接告诉总管你要做什么，或点击下方快捷操作立即开始。")}</p>
      <div class="nx-welcome-acts">
        <button type="button" class="nx-btn sm" onClick={() => navigate({ item: "new:dir" })}>
          {t("指定目录直接派任务")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => onSamplePrompt(t("帮我开启一个专题（Topic × Master），先做双脑方案论证再推进实现："))}>
          {t("发起 Topic × Master 专题")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "settings", item: "automation" })}>
          {t("管理 Shift 定时任务")}
        </button>
      </div>
    </div>
  );
}
