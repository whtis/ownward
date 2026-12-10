// 首屏欢迎与新用户开箱引导入口（V4）：
// - 全新空库（尚未建立任何角色且未跳过引导）自动展开两步内嵌引导卡（OnboardingCard）；
// - 已完成或已跳过时渲染紧凑快捷卡，按当前已启用引擎与后台 AI 状态诚实呈现就绪态，保留一键重开「导入历史项目」入口。
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { caps, refreshCatalog } from "../new/catalog.ts";
import { OnboardingCard, type OnboardingPayload } from "../onboarding/OnboardingCard.tsx";
import { navigate, TODAY_CALENDAR } from "../router.ts";
import type { BreakerIncident } from "../types.ts";
import { resolveWelcomeState } from "./welcome-model.ts";

export function WelcomeCard({ breaker }: { breaker?: BreakerIncident | null }) {
  const [payload, setPayload] = useState<OnboardingPayload | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [rev, setRev] = useState(0);
  const allowAutoExpand = useRef(true);

  useEffect(() => {
    let alive = true;
    void refreshCatalog();
    void getJSON<OnboardingPayload>("/api/onboarding/state?welcome")
      .then((res) => {
        if (!alive || !res) return;
        setPayload(res);
        if (allowAutoExpand.current && Array.isArray(res.clis) && !res.state?.completedAt && !res.state?.dismissedAt && (res.existingRolesCount ?? 0) === 0) {
          allowAutoExpand.current = false;
          setExpanded(true);
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [rev]);

  if (expanded) {
    return (
      <OnboardingCard
        initial={payload}
        mode="inline"
        onImported={() => {
          allowAutoExpand.current = false;
          setExpanded(false);
          setRev((v) => v + 1);
        }}
        onDismiss={() => {
          allowAutoExpand.current = false;
          setExpanded(false);
          void postResult("/api/onboarding/dismiss", {});
        }}
      />
    );
  }

  const view = resolveWelcomeState({ payload, catalog: caps.value, breaker });

  return (
    <div class="nx-welcome-card" data-state={view.readiness}>
      <div class="nx-welcome-hd">
        <b class="nx-welcome-title">
          <span class="nx-welcome-dot" aria-hidden="true" />
          <span>{t(view.titleKey)}</span>
        </b>
        {(view.pills.length > 0 || view.allDisabled) && (
          <div class="nx-welcome-clis">
            {view.pills.length > 0 ? view.pills.map((p) => {
              const tip = p.tone === "ok"
                ? t("{0} · 已就绪", p.label)
                : p.tone === "paused"
                  ? t(breaker?.status === "paused" ? "{0} · 后台 AI 已暂停" : "{0} · 后台 AI 暂时不可用", p.label)
                  : t("{0} · 未安装", p.label);
              return (
                <span
                  key={p.id}
                  class="nx-welcome-cli"
                  data-engine={p.id}
                  data-ok={p.tone === "ok" ? "true" : undefined}
                  data-paused={p.tone === "paused" ? "true" : undefined}
                  title={tip}
                >
                  {p.tone === "ok" ? "✓ " : "· "}{p.id}
                </span>
              );
            }) : (
              <span class="nx-welcome-cli">{t("未启用引擎")}</span>
            )}
          </div>
        )}
      </div>
      <p class="nx-dim">{t(view.descKey)}</p>
      <div class="nx-welcome-acts">
        <button
          type="button"
          class="nx-btn sm"
          data-act="expand-onboarding"
          onClick={() => {
            allowAutoExpand.current = false;
            setPayload(null);
            setExpanded(true);
          }}
        >
          {t("导入历史对话与项目")}
        </button>
        {view.readiness === "no-engine" && (
          <button
            type="button"
            class="nx-btn sm ghost"
            data-act="open-engine-settings"
            onClick={() => navigate({ tab: "settings", item: "system" })}
          >
            {t("前往引擎设置")}
          </button>
        )}
        <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ item: "new:dir" })}>
          {t("指定目录直接派任务")}
        </button>
        <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ ...TODAY_CALENDAR, calendarView: "list" })}>
          {t("管理定时任务")}
        </button>
      </div>
    </div>
  );
}
