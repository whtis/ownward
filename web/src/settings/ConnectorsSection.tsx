// 连接器：飞书 / GitHub 的开关与参数（控制面 connectors.*）+ 凭据状态 + 飞书多机器人绑定管理。
import { useEffect, useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { lazyPage } from "../lazy.tsx";
import { larkBots, refreshLarkBots, type LarkBotBinding } from "../lark/bots-store.ts";
import { LazyLarkBotModal } from "../lark/LarkBotModalHost.tsx";
import { fullRoles, loadFullRoles } from "../roles/data.ts";
import { assistantName } from "../state/assistant-name.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { Blocks } from "./ControlFields.tsx";
import { Dot, Loading, Panel } from "./bits.tsx";
import { SOURCE_NAMES, sourceHealth } from "./run-model.ts";

function Credentials() {
  const st = daemonState.value as any;
  if (!st) return <Loading text="正在等待 daemon 状态…" />;
  return (
    <div class="nx-set-rows">
      {SOURCE_NAMES.map(([k, name]) => {
        const on = !!st.sources?.[k], h = sourceHealth(k, st);
        const cred = k === "lark" ? "凭据在 lark-cli 里（lark-cli auth status 查看）" : "凭据在 gh 里（gh auth status 查看）";
        return <div class="nx-set-row" key={k}><Dot tone={on ? h.tone : "hollow"} /><b>{t(name)}</b><span class="nx-dim">{on ? t("已启用") : t("未启用")} · {t(cred)}</span></div>;
      })}
    </div>
  );
}

function LarkBotsBlock() {
  const snap = larkBots.value;
  const [modal, setModal] = useState<{ editing?: LarkBotBinding | null } | null>(null);
  const [busyId, setBusyId] = useState("");

  useEffect(() => {
    void refreshLarkBots(true);
    if (!fullRoles.value) void loadFullRoles();
  }, []);

  const targetText = (b: LarkBotBinding) => {
    if (b.target.kind === "assistant") return t("主助手（{0}）", assistantName());
    const roleId = b.target.roleId;
    const role = (fullRoles.value || []).find((r) => r.id === roleId);
    return t("角色 · {0}", role?.name || roleId);
  };

  const toggleBot = async (b: LarkBotBinding) => {
    setBusyId(b.id);
    try {
      const r = await postResult<{ msg?: string }>("/api/lark/bots/toggle", { id: b.id, enabled: !b.enabled });
      toast(r.ok ? (r.msg || t("已更新")) : (r.msg || t("操作失败")), r.ok ? "info" : "bad");
      if (r.ok) await refreshLarkBots(true);
    } finally {
      setBusyId("");
    }
  };

  const testBot = async (b: LarkBotBinding) => {
    setBusyId(b.id);
    try {
      const r = await postResult<{ msg?: string }>("/api/lark/bots/test", { id: b.id });
      toast(r.ok ? (r.msg || t("测试卡已发到飞书，请点击卡片上的按钮验证回调")) : (r.msg || t("发送测试卡失败")), r.ok ? "info" : "bad");
    } finally {
      setBusyId("");
    }
  };

  const bots = snap?.bots ?? [];
  return (
    <div class="nx-lb-list" data-field="/connectors/lark/bots">
      {!snap ? (
        <Loading text="正在读取飞书机器人配置…" />
      ) : (
        <>
          {snap.cliInstalled === false && (
            <div class="nx-lb-note">{t("本机未检测到 lark-cli，请先安装后再绑定飞书机器人。")}</div>
          )}
          {bots.length === 0 ? (
            <div class="nx-dim">{t("还没有绑定飞书机器人。绑定后可在飞书里直接私聊主助手或指定角色，并在卡片上直接点击审批与放行按钮。")}</div>
          ) : (
            bots.map((b) => (
              <div class="nx-lb-card-row" key={b.id} data-bot-id={b.id}>
                <div class="nx-lb-card-meta">
                  <div class="nx-lb-card-top">
                    <span class="nx-lb-dot" data-on={b.enabled && snap.enabled ? "true" : undefined} aria-hidden="true" />
                    <strong>{b.label || b.profile}</strong>
                    <span class="nx-tag">{targetText(b)}</span>
                    <span class="nx-tag">{b.enabled ? t("已启用") : t("已停用")}</span>
                  </div>
                  <div class="nx-lb-card-sub mono">
                    profile: {b.profile}{b.appId ? ` · ${b.appId}` : ""}{b.ownerOpenId ? ` · ${b.ownerOpenId.slice(0, 12)}…` : ""}
                  </div>
                </div>
                <div class="nx-lb-card-acts">
                  {!snap.staging && (
                    <button type="button" class="nx-btn sm" disabled={busyId === b.id} onClick={() => void testBot(b)}>
                      {t("发测试卡")}
                    </button>
                  )}
                  <button type="button" class="nx-btn sm ghost" disabled={busyId === b.id} onClick={() => void toggleBot(b)}>
                    {b.enabled ? t("停用") : t("启用")}
                  </button>
                  <button type="button" class="nx-btn sm ghost" onClick={() => setModal({ editing: b })}>
                    {t("编辑")}
                  </button>
                </div>
              </div>
            ))
          )}
          <div class="nx-lb-row">
            <button type="button" class="nx-btn sm" data-act="add-lark-bot" onClick={() => setModal({ editing: null })}>
              ＋ {t("绑定飞书机器人")}
            </button>
            <span class="nx-dim">{t("也可在每个角色入口或新建会话页直接绑定")}</span>
          </div>
        </>
      )}
      {modal && (
        <LazyLarkBotModal
          editing={modal.editing ?? null}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}

const Boss = lazyPage(() => import("./BossPanel.tsx").then(m => m.BossPanel), { inline: true });

// 只有主动打开才从本机读取求职记录。退出面板时连草稿和预览一起卸载。
function BossEntry() {
  const [open, setOpen] = useState(false);
  if (isRemoteSession()) return null;
  return <div data-boss-entry="true">
    <Panel title="BOSS 直聘" desc="仅本机可用。设置自动投递，跟踪沟通和简历进展。"
      actions={<button class="nx-btn" type="button" aria-expanded={open} data-act="boss" onClick={() => setOpen(!open)}>
        {open ? t("收起") : t("投递管理")}
      </button>}>
      {open && <Boss />}
    </Panel>
  </div>;
}

export function ConnectorsSection() {
  return <>
    <BossEntry />
    <Blocks sec="connectors" slots={{ creds: <Credentials />, bots: <LarkBotsBlock /> }} />
  </>;
}
