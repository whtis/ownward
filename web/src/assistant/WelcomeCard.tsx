// 首屏欢迎与新用户开箱引导入口（V4）：
// - 全新空库（尚未建立任何角色且未跳过引导）自动展开三步内嵌引导卡（OnboardingCard）；
// - 已完成或已跳过时渲染紧凑快捷卡，保留一键重开「导入历史项目」入口。
import { useEffect, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { OnboardingCard, type OnboardingPayload } from "../onboarding/OnboardingCard.tsx";
import { navigate, TODAY_CALENDAR } from "../router.ts";

export function WelcomeCard({ onSamplePrompt }: { onSamplePrompt: (text: string) => void }) {
  const [payload, setPayload] = useState<OnboardingPayload | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    void getJSON<OnboardingPayload>("/api/onboarding/state?welcome")
      .then((res) => {
        if (!alive || !res) return;
        setPayload(res);
        if (Array.isArray(res.clis) && !res.state?.completedAt && !res.state?.dismissedAt && (res.existingRolesCount ?? 0) === 0) {
          setExpanded(true);
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  if (expanded) {
    return (
      <OnboardingCard
        initial={payload}
        mode="inline"
        onImported={() => { setExpanded(false); setPayload(null); }}
        onDismiss={() => {
          setExpanded(false);
          void postResult("/api/onboarding/dismiss", {});
        }}
      />
    );
  }

  const clis = payload?.clis || [];

  return (
    <div class="nx-welcome-card">
      <div class="nx-welcome-hd">
        <b>{t("开箱即用 · 总管操盘手已就绪")}</b>
        {clis.length > 0 && (
          <div class="nx-welcome-clis">
            {clis.slice(0, 3).map((c) => (
              <span key={c.id} class="nx-welcome-cli" data-ok={c.installed ? "true" : undefined}>
                {c.installed ? "✓ " : "· "}{c.id}
              </span>
            ))}
          </div>
        )}
      </div>
      <p class="nx-dim">{t("无需预先配置复杂角色：直接告诉总管你要做什么，或从本机历史对话一键导入常驻项目。")}</p>
      <div class="nx-welcome-acts">
        <button type="button" class="nx-btn sm" data-act="expand-onboarding" onClick={() => { setPayload(null); setExpanded(true); }}>
          {t("导入历史对话与项目")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ item: "new:dir" })}>
          {t("指定目录直接派任务")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => onSamplePrompt(t("帮我开启一个专题（Topic × Master），先做双脑方案论证再推进实现："))}>
          {t("发起 Topic × Master 专题")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ ...TODAY_CALENDAR, calendarView: "list" })}>
          {t("管理 Shift 定时任务")}
        </button>
      </div>
    </div>
  );
}
