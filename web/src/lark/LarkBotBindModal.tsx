// 飞书机器人快捷绑定弹层：支持从角色入口、主助手头牌或设置页打开；
// 支持两种凭据来源：① 选本机已有 lark-cli profile；② 直接填 App ID + App Secret（经 stdin 写入 lark-cli，不进 config.json）；
// 支持三种 ownerOpenId 获取方式：自动带出、1 键配对码捕获、按邮箱/手机号查询或手填。
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { assistantName } from "../state/assistant-name.ts";
import { toast } from "../state/toast.ts";
import { fullRoles, loadFullRoles } from "../roles/data.ts";
import {
  larkBots,
  refreshLarkBots,
  type LarkBotBinding,
  type LarkBotTarget,
  type LarkCliProfileInfo,
} from "./bots-store.ts";

interface ReadinessInfo {
  ok: boolean;
  botName?: string;
  messageReady?: boolean;
  cardReady?: boolean;
  warnings?: string[];
  error?: string;
}

interface PairInfo {
  pairId: string;
  profile: string;
  code: string;
  status: "waiting" | "matched" | "expired" | "error";
  ownerOpenId?: string;
  error?: string;
  expiresAt: string;
}

export interface LarkBotBindModalProps {
  /** 预设绑定目标；从角色入口或主助手打开时锁定，从设置页「添加绑定」打开时可选 */
  target?: LarkBotTarget;
  targetName?: string;
  /** 编辑已有绑定 */
  editing?: LarkBotBinding | null;
  onClose: () => void;
  onSaved?: () => void;
}

export function LarkBotBindModal({ target: initialTarget, targetName, editing, onClose, onSaved }: LarkBotBindModalProps) {
  const snap = larkBots.value;
  const profiles: LarkCliProfileInfo[] = snap?.profiles ?? [];
  const lockedTarget = initialTarget ?? editing?.target ?? null;

  const [targetKind, setTargetKind] = useState<"assistant" | "role">(lockedTarget?.kind ?? "assistant");
  const [roleId, setRoleId] = useState<string>(lockedTarget?.kind === "role" ? lockedTarget.roleId : "");
  const [mode, setMode] = useState<"profile" | "credentials">(() => {
    if (editing?.profile) return "profile";
    return profiles.length > 0 ? "profile" : "credentials";
  });
  const [profile, setProfile] = useState<string>(editing?.profile || profiles[0]?.name || "");
  const [appId, setAppId] = useState<string>(editing?.appId || "");
  const [appSecret, setAppSecret] = useState<string>("");
  const [brand, setBrand] = useState<"feishu" | "lark">("feishu");
  const [profileName, setProfileName] = useState<string>(editing?.profile || "");
  const [label, setLabel] = useState<string>(editing?.label || "");
  const [ownerOpenId, setOwnerOpenId] = useState<string>(editing?.ownerOpenId || "");
  const [enabled, setEnabled] = useState<boolean>(editing ? editing.enabled : true);

  const [lookupOpen, setLookupOpen] = useState(false);
  const [lookupContact, setLookupContact] = useState("");
  const [lookingUp, setLookingUp] = useState(false);

  const [pair, setPair] = useState<PairInfo | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [readiness, setReadiness] = useState<ReadinessInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [err, setErr] = useState("");
  const pairIdRef = useRef<string>("");

  useEffect(() => {
    void refreshLarkBots(true);
    if (!lockedTarget && !fullRoles.value) void loadFullRoles();
  }, [lockedTarget]);

  // 首次载入 profiles 后自动选默认项并回填该 profile 已知的 ownerOpenId
  useEffect(() => {
    if (mode !== "profile" || !profiles.length) return;
    if (!profile) {
      const first = profiles.find((p) => p.active) || profiles[0]!;
      setProfile(first.name);
      if (!ownerOpenId && first.ownerOpenId) setOwnerOpenId(first.ownerOpenId);
      if (!label) setLabel(first.name);
    } else if (!ownerOpenId) {
      const hit = profiles.find((p) => p.name === profile);
      if (hit?.ownerOpenId) setOwnerOpenId(hit.ownerOpenId);
    }
  }, [profiles.length, mode]);

  // Esc 关闭弹层 + 清理未完成的配对会话
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (pairIdRef.current) void postResult("/api/lark/bots/pair/cancel", { pairId: pairIdRef.current });
    };
  }, [onClose]);

  // 轮询配对状态
  useEffect(() => {
    if (!pair || pair.status !== "waiting") return;
    pairIdRef.current = pair.pairId;
    const timer = window.setInterval(async () => {
      try {
        const res = await getJSON<PairInfo & { ok?: boolean }>(`/api/lark/bots/pair/status?pairId=${encodeURIComponent(pair.pairId)}`);
        if (!res) return;
        setPair(res);
        if (res.status === "matched" && res.ownerOpenId) {
          pairIdRef.current = "";
          setOwnerOpenId(res.ownerOpenId);
          if (res.profile && mode === "credentials") {
            setProfile(res.profile);
            setProfileName(res.profile);
          }
          toast(t("已自动识别你的飞书 OpenID"));
          window.clearInterval(timer);
        } else if (res.status === "expired" || res.status === "error") {
          pairIdRef.current = "";
          window.clearInterval(timer);
        }
      } catch { /* ignore transient poll error */ }
    }, 1800);
    return () => window.clearInterval(timer);
  }, [pair?.pairId, pair?.status]);

  const effectiveTarget: LarkBotTarget | null = lockedTarget
    ? lockedTarget
    : targetKind === "assistant"
      ? { kind: "assistant" }
      : roleId.trim()
        ? { kind: "role", roleId: roleId.trim() }
        : null;

  const displayTarget = targetName
    || (effectiveTarget?.kind === "assistant"
      ? assistantName()
      : effectiveTarget?.kind === "role"
        ? ((fullRoles.value || []).find((r) => r.id === effectiveTarget.roleId)?.name || effectiveTarget.roleId)
        : t("未选择目标"));

  const onSelectProfile = (next: string) => {
    setProfile(next);
    const info = profiles.find((p) => p.name === next);
    if (info) {
      if (info.ownerOpenId) setOwnerOpenId(info.ownerOpenId);
      if (!editing && (!label || profiles.some((p) => p.name === label))) setLabel(info.name);
      if (info.appId) setAppId(info.appId);
    }
  };

  function credPayload() {
    if (mode === "credentials") {
      return {
        mode: "credentials" as const,
        appId: appId.trim(),
        appSecret: appSecret.trim(),
        brand,
        ...(profileName.trim() ? { profileName: profileName.trim() } : {}),
      };
    }
    return {
      mode: "profile" as const,
      profile: profile.trim(),
      ...(appId.trim() ? { appId: appId.trim() } : {}),
    };
  }

  async function startPairing() {
    setErr("");
    if (mode === "credentials" && (!appId.trim() || !appSecret.trim())) {
      setErr(t("请先填写 App ID 和 App Secret，再发起配对"));
      return;
    }
    if (mode === "profile" && !profile.trim()) {
      setErr(t("请先选择一个 lark-cli profile"));
      return;
    }
    setPairBusy(true);
    try {
      const res = await postResult<PairInfo & { appId?: string; msg?: string }>("/api/lark/bots/pair/start", {
        ...credPayload(),
        targetLabel: displayTarget,
      });
      if (!res.ok) {
        setErr(res.msg || t("发起配对失败"));
        return;
      }
      setPair({
        pairId: res.pairId,
        profile: res.profile,
        code: res.code,
        status: res.status,
        expiresAt: res.expiresAt,
      });
      if (res.profile) {
        setProfile(res.profile);
        if (!profileName) setProfileName(res.profile);
      }
      void refreshLarkBots(true);
    } finally {
      setPairBusy(false);
    }
  }

  async function lookupOwner() {
    setErr("");
    const v = lookupContact.trim();
    if (!v) { setErr(t("请填写邮箱或手机号")); return; }
    setLookingUp(true);
    try {
      const isEmail = v.includes("@");
      const res = await postResult<{ openId?: string; profile?: string; msg?: string }>("/api/lark/bots/lookup-owner", {
        ...credPayload(),
        ...(isEmail ? { email: v } : { mobile: v }),
      });
      if (!res.ok) {
        setErr(res.msg || t("未查到 OpenID"));
        return;
      }
      if (res.openId) {
        setOwnerOpenId(res.openId);
        setLookupOpen(false);
        toast(t("已自动填入 OpenID"));
      }
      if (res.profile) setProfile(res.profile);
      void refreshLarkBots(true);
    } finally {
      setLookingUp(false);
    }
  }

  async function submit(e: Event) {
    e.preventDefault();
    setErr("");
    if (!effectiveTarget) { setErr(t("请选择要绑定的角色")); return; }
    if (mode === "credentials" && !editing && (!appId.trim() || !appSecret.trim())) {
      setErr(t("请填写 App ID 和 App Secret"));
      return;
    }
    if (mode === "profile" && !profile.trim()) {
      setErr(t("请选择 lark-cli profile"));
      return;
    }
    setSaving(true);
    try {
      const res = await postResult<{ bot?: LarkBotBinding; readiness?: ReadinessInfo; msg?: string }>("/api/lark/bots/bind", {
        ...(editing?.id ? { id: editing.id } : {}),
        target: effectiveTarget,
        ...credPayload(),
        label: label.trim() || undefined,
        ownerOpenId: ownerOpenId.trim(),
        enabled,
      });
      if (!res.ok) {
        setErr(res.msg || t("保存绑定失败"));
        return;
      }
      if (res.readiness) setReadiness(res.readiness);
      await refreshLarkBots(true);
      toast(res.msg || t("已保存飞书机器人绑定"));
      onSaved?.();
      if (!res.readiness?.warnings?.length) onClose();
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setErr("");
    setTesting(true);
    try {
      const res = await postResult<{ msg?: string }>("/api/lark/bots/test", editing?.id
        ? { id: editing.id }
        : { profile: profile.trim(), ownerOpenId: ownerOpenId.trim(), label: label.trim() || displayTarget });
      if (!res.ok) {
        setErr(res.msg || t("发送测试卡失败"));
        return;
      }
      toast(res.msg || t("测试卡已发到飞书，请点击卡片上的按钮验证回调"));
    } finally {
      setTesting(false);
    }
  }

  async function doUnbind() {
    if (!editing) return;
    setErr("");
    setUnbinding(true);
    try {
      const res = await postResult<{ msg?: string }>("/api/lark/bots/unbind", { id: editing.id });
      if (!res.ok) {
        setErr(res.msg || t("解除绑定失败"));
        return;
      }
      await refreshLarkBots(true);
      toast(t("已解除飞书机器人绑定"));
      onSaved?.();
      onClose();
    } finally {
      setUnbinding(false);
    }
  }

  const activeRoles = (fullRoles.value || []).filter((r) => r.status !== "archived");

  return (
    <div class="nx-lb-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="nx-lb-modal" role="dialog" aria-modal="true" aria-labelledby="nx-lb-title">
        <header class="nx-lb-head">
          <div>
            <h2 id="nx-lb-title" class="nx-lb-title">{editing ? t("管理飞书机器人") : t("绑定飞书机器人")}</h2>
            <p class="nx-lb-sub">{t("目标：{0}", displayTarget)}</p>
          </div>
          <button type="button" class="nx-btn sm ghost" aria-label={t("关闭")} onClick={onClose}>✕</button>
        </header>

        <form class="nx-lb-body" onSubmit={(e) => void submit(e)}>
          {snap?.staging && (
            <div class="nx-lb-note">{t("当前为预发布模式：可保存绑定配置，但不会启用真实飞书长连接与外发。")}</div>
          )}

          {!lockedTarget && (
            <div class="nx-lb-field">
              <label class="nx-lb-label">{t("绑定给谁")}</label>
              <div class="nx-lb-row">
                <div class="nx-segctl">
                  <button type="button" class="nx-lb-seg" data-on={targetKind === "assistant" ? "true" : undefined} onClick={() => setTargetKind("assistant")}>
                    {t("主助手（{0}）", assistantName())}
                  </button>
                  <button type="button" class="nx-lb-seg" data-on={targetKind === "role" ? "true" : undefined} onClick={() => setTargetKind("role")}>
                    {t("指定角色")}
                  </button>
                </div>
              </div>
              {targetKind === "role" && (
                <select class="nx-select nx-lb-in" value={roleId} onChange={(e) => setRoleId((e.currentTarget as HTMLSelectElement).value)}>
                  <option value="">{t("选择一个角色…")}</option>
                  {activeRoles.map((r) => (
                    <option key={r.id} value={r.id}>{r.name || r.id} ({r.id})</option>
                  ))}
                </select>
              )}
            </div>
          )}

          <div class="nx-lb-field">
            <label class="nx-lb-label">{t("机器人凭据来源")}</label>
            <div class="nx-segctl">
              <button type="button" class="nx-lb-seg" data-on={mode === "profile" ? "true" : undefined} onClick={() => setMode("profile")}>
                {t("已有 lark-cli 配置")}
              </button>
              <button type="button" class="nx-lb-seg" data-on={mode === "credentials" ? "true" : undefined} onClick={() => setMode("credentials")}>
                {t("填写 App ID / Secret")}
              </button>
            </div>
          </div>

          {mode === "profile" ? (
            <div class="nx-lb-field">
              <label class="nx-lb-label" htmlFor="nx-lb-profile">{t("选择 lark-cli profile")}</label>
              {profiles.length > 0 ? (
                <select id="nx-lb-profile" class="nx-select nx-lb-in" value={profile} onChange={(e) => onSelectProfile((e.currentTarget as HTMLSelectElement).value)}>
                  <option value="">{t("选择一个飞书机器人…")}</option>
                  {profiles.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} ({p.appId}){p.active ? ` · ${t("当前默认")}` : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <div class="nx-lb-hint">{t("未检测到已有 profile，可切换到「填写 App ID / Secret」直接接入。")}</div>
              )}
            </div>
          ) : (
            <div class="nx-lb-cred-box">
              <div class="nx-lb-grid2">
                <div class="nx-lb-field">
                  <label class="nx-lb-label" htmlFor="nx-lb-appid">App ID</label>
                  <input id="nx-lb-appid" type="text" class="nx-lb-in mono" placeholder="cli_a950..." value={appId} onInput={(e) => setAppId((e.currentTarget as HTMLInputElement).value)} />
                </div>
                <div class="nx-lb-field">
                  <label class="nx-lb-label" htmlFor="nx-lb-brand">{t("平台")}</label>
                  <select id="nx-lb-brand" class="nx-select nx-lb-in" value={brand} onChange={(e) => setBrand((e.currentTarget as HTMLSelectElement).value as "feishu" | "lark")}>
                    <option value="feishu">{t("飞书（国内版）")}</option>
                    <option value="lark">Lark (International)</option>
                  </select>
                </div>
              </div>
              <div class="nx-lb-field">
                <label class="nx-lb-label" htmlFor="nx-lb-secret">App Secret</label>
                <input id="nx-lb-secret" type="password" class="nx-lb-in mono" autoComplete="off" placeholder={t("仅用于写入本机 lark-cli 安全存储，不写入 config.json")} value={appSecret} onInput={(e) => setAppSecret((e.currentTarget as HTMLInputElement).value)} />
              </div>
              <div class="nx-lb-field">
                <label class="nx-lb-label" htmlFor="nx-lb-pname">{t("配置名称（可选）")}</label>
                <input id="nx-lb-pname" type="text" class="nx-lb-in" placeholder={t("留空自动生成，如 ownward-xxxx")} value={profileName} onInput={(e) => setProfileName((e.currentTarget as HTMLInputElement).value)} />
              </div>
            </div>
          )}

          <div class="nx-lb-field">
            <div class="nx-lb-label-row">
              <label class="nx-lb-label" htmlFor="nx-lb-openid">{t("你的飞书 OpenID（该应用隔离）")}</label>
              <div class="nx-lb-inline-acts">
                <button type="button" class="nx-link" disabled={pairBusy} onClick={() => void startPairing()}>
                  {pairBusy ? t("正在启动配对…") : t("发配对码自动获取")}
                </button>
                <span class="nx-dim">·</span>
                <button type="button" class="nx-link" onClick={() => setLookupOpen((v) => !v)}>
                  {t("按邮箱/手机号查")}
                </button>
              </div>
            </div>
            <input id="nx-lb-openid" type="text" class="nx-lb-in mono" placeholder="ou_..." value={ownerOpenId} onInput={(e) => setOwnerOpenId((e.currentTarget as HTMLInputElement).value)} />
            <div class="nx-lb-hint">{t("飞书不同应用的 OpenID 相互独立，只用于校验操作者是你本人与定向发卡。")}</div>

            {pair && (
              <div class="nx-lb-pair" data-status={pair.status}>
                {pair.status === "waiting" ? (
                  <>
                    <div>{t("请在飞书里给这个机器人私聊发送以下一次性配对码（3 分钟有效）：")}</div>
                    <div class="nx-lb-code mono">{pair.code}</div>
                    <div class="nx-lb-hint">{t("正在监听配对消息，发送后会自动填入你的 OpenID…")}</div>
                  </>
                ) : pair.status === "matched" ? (
                  <div>{t("配对成功，已填入 OpenID：")} <span class="mono">{pair.ownerOpenId}</span></div>
                ) : (
                  <div>{pair.error || t("配对已超时，请重新获取配对码")}</div>
                )}
              </div>
            )}

            {lookupOpen && (
              <div class="nx-lb-lookup">
                <input type="text" class="nx-lb-in" placeholder={t("输入飞书绑定的邮箱或手机号")} value={lookupContact} onInput={(e) => setLookupContact((e.currentTarget as HTMLInputElement).value)} />
                <button type="button" class="nx-btn sm" disabled={lookingUp} onClick={() => void lookupOwner()}>
                  {lookingUp ? t("查询中…") : t("查询")}
                </button>
              </div>
            )}
          </div>

          <div class="nx-lb-grid2">
            <div class="nx-lb-field">
              <label class="nx-lb-label" htmlFor="nx-lb-label">{t("显示名称（可选）")}</label>
              <input id="nx-lb-label" type="text" class="nx-lb-in" placeholder={t("例如：Tis.AI分身")} value={label} onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="nx-lb-field nx-lb-toggle-wrap">
              <label class="nx-check-l">
                <input type="checkbox" checked={enabled} disabled={Boolean(snap?.staging)} onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)} />
                <span>{t("保存后立即启用长连接与卡片回调")}</span>
              </label>
            </div>
          </div>

          {readiness && (
            <div class="nx-lb-ready" data-ok={readiness.ok ? "true" : "false"}>
              <div>
                <strong>{readiness.botName ? t("机器人：{0}", readiness.botName) : t("连通性检测结果")}</strong>
                {" · "}
                {readiness.messageReady ? t("私聊事件就绪") : t("私聊事件未就绪")}
                {" · "}
                {readiness.cardReady ? t("卡片回调就绪") : t("卡片回调未就绪")}
              </div>
              {readiness.warnings?.length ? (
                <ul class="nx-lb-warns">
                  {readiness.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              ) : null}
            </div>
          )}

          {err && <div class="nx-lb-err" role="alert">{err}</div>}

          <footer class="nx-lb-foot">
            <div class="nx-lb-foot-l">
              {editing && (
                <button type="button" class="nx-btn sm danger" disabled={unbinding || saving} onClick={() => void doUnbind()}>
                  {unbinding ? t("解绑中…") : t("解除绑定")}
                </button>
              )}
              {(editing || (ownerOpenId.trim() && profile.trim())) && !snap?.staging && (
                <button type="button" class="nx-btn sm" disabled={testing || saving} onClick={() => void sendTest()}>
                  {testing ? t("发送中…") : t("发测试卡")}
                </button>
              )}
            </div>
            <div class="nx-lb-foot-r">
              <button type="button" class="nx-btn sm ghost" onClick={onClose}>{t("取消")}</button>
              <button type="submit" class="nx-btn sm primary" disabled={saving}>
                {saving ? t("保存中…") : t("保存绑定")}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
