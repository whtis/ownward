// 连接器：飞书 / GitHub / Gmail 的开关与参数（控制面 connectors.*，改完事务化重启）+ 凭据状态。
// 2026-11-09 重排：股票（connectors.stock + 自选）搬去「投资」节（InvestSection.tsx）。
import { t } from "../i18n.ts";
import { daemonState } from "../state.ts";
import { Blocks } from "./ControlFields.tsx";
import { Dot, Loading } from "./bits.tsx";
import { SOURCE_NAMES, sourceHealth } from "./run-model.ts";

function Credentials() {
  const st = daemonState.value as any;
  if (!st) return <Loading text="正在等待 daemon 状态…" />;
  return (
    <div class="nx-set-rows">
      {SOURCE_NAMES.map(([k, name]) => {
        const on = !!st.sources?.[k], h = sourceHealth(k, st);
        const cred = k === "gmail" ? (st.gmailConfigured ? "已授权" : "未授权：运行 bun scripts/gmail-auth.ts") : k === "lark" ? "凭据在 lark-cli 里（lark-cli auth status 查看）" : k === "github" ? "凭据在 gh 里（gh auth status 查看）" : "无需凭据";
        return <div class="nx-set-row" key={k}><Dot tone={on ? h.tone : "hollow"} /><b>{t(name)}</b><span class="nx-dim">{on ? t("已启用") : t("未启用")} · {t(cred)}</span></div>;
      })}
    </div>
  );
}

export function ConnectorsSection() {
  return <Blocks sec="connectors" slots={{ creds: <Credentials /> }} />;
}
