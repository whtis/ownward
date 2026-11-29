// 头部「‹」（DESIGN §8 回退一条链）：有来处（从主助手卡 / 今日页 / 设置页链接…点进来的）写「‹ 主助手」并回到那一处（地址、面板、定位都还原）；
// 没有来处就回收件箱（手机 = 列表页）。桌面上没有来处时不显示（列表一直在，work.css .nx-back）。一件事 / 主助手等特殊页 / PR 页共用一个。
import { t } from "../i18n.ts";
import { backPlace, goBack } from "../router.ts";

export function BackButton({ destination }: { destination?: { label: string; close: () => void } } = {}) {
  const p = destination?.label ?? backPlace();
  return (
    <button type="button" class="nx-back nx-icon-btn" data-from={p ? "true" : undefined} aria-label={p ? t("返回{0}", t(p)) : t("返回收件箱")} onClick={destination?.close ?? goBack}>
      ‹{p && <span class="nx-back-t">{t(p)}</span>}
    </button>
  );
}
