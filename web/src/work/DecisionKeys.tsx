// 三个键：允许一次 ⏎ · 本任务都允许 · 拒绝 esc（DESIGN.md §9.3 / §9.7）。请求坞、列表 peek、今日页「需要你」卡共用这一个，
// 三处长一个样、灰掉的档位一个理由（rememberLimit）。作答只走 state/decisions.ts submitDecision（规则 13），阶段从 cardPhases 读。
// 接两种形状：会话 DTO 的 pending[]（PendingItem）或 GET /api/decisions 的一条（DecisionView）——keyTarget 归一。
// 「2 小时」「总是」不在这里：那两档只在坞的「更多 ▾」里，必须点按（§9.4）。提问类不是三个键能答的，只给「跳过」。
// 拍板（signoff）：三个键换成选项按钮（每个选项一个）+「搁置」；没有任何「记住」（四道人工门，§9.5）。
import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { phaseOf, submitDecision } from "../state/decisions.ts";
import type { DecisionView, PendingItem } from "../types.ts";
import { dockKeys, keyTarget, type CardPhase, type DockKey, type KeyTarget } from "./decision-model.ts";

type BeforeSubmit = (id: string) => Promise<void>;
export const DecisionGuard = createContext<BeforeSubmit | undefined>(undefined);

export type DecisionKeysProps = {
  decision: DecisionView | PendingItem;
  /** sm = 24 高（列表 peek、今日页）；缺省 28（坞）。手机坞由 Dock 自己的 CSS 拉到 44 高 */
  size?: "sm";
  /** 画 ⏎ / esc 的小字提示（只有坞里 Enter / Esc 真生效，peek 与今日页别画） */
  hints?: boolean;
  /** 手机形态：「本任务」短标签 */
  mobile?: boolean;
  /** 答完（settled / error）回调，peek 可以据此收起 */
  onDone?: (phase: CardPhase) => void;
};

/** 一个键按下去：取 choice + remember 提交 */
export async function pressKey(id: string, k: Pick<DockKey, "choice" | "remember"> & { answer?: string }, onDone?: (p: CardPhase) => void, guard?: BeforeSubmit): Promise<CardPhase> {
  const ph = await submitDecision(id, k.choice, { ...(k.remember ? { remember: k.remember } : {}), ...(k.answer ? { answer: k.answer } : {}) }, guard);
  onDone?.(ph);
  return ph;
}

/** 拍板里要再点一次确认的选项：evolve 门的第一个选项（「上线」= 合并代码并重启 daemon，choice-options.ts 把肯定项放在第一个）。
 *  原来的行动卡有这层确认（ActionCard「批准上线」），进坞后不能少 */
const CONFIRM_ASK: Partial<Record<NonNullable<KeyTarget["gate"]>, string>> = { evolve: "上线会合并代码并重启 daemon，确定？" };
const needsConfirm = (target: KeyTarget, label: string) => !!target.gate && !!CONFIRM_ASK[target.gate] && (target.options || [])[0] === label;

export function DecisionKeys({ decision, size, hints, mobile, onDone }: DecisionKeysProps) {
  const guard = useContext(DecisionGuard);
  const target = keyTarget(decision);
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!target) return <span class="nx-keys-note nx-dim">{t("正在判定…")}</span>;
  const ph = phaseOf(target.id), busy = ph.k === "submitting";
  const sm = size === "sm" ? " sm" : "";
  if (target.kind === "question") {
    return (
      <div class="nx-keys" data-kind="question" data-size={size}>
        <span class="nx-keys-note nx-dim">{t("去那件事的请求坞里回答")}</span>
        <button type="button" class={`nx-btn ghost${sm}`} data-act="deny" disabled={busy} title={t("不回答，告诉 agent 你跳过了这个问题")} onClick={() => void pressKey(target.id, { choice: "deny", remember: "" }, onDone, guard)}>{busy ? t("提交中…") : t("跳过")}</button>
      </div>
    );
  }
  if (target.kind === "signoff") {
    const { main: keys } = dockKeys("none", { signoff: target.options || [] });
    if (confirming !== null) {
      const k = keys.find((x) => x.act === "option" && x.answer === confirming);
      const ask = (target.gate && CONFIRM_ASK[target.gate]) || "";
      return (
        <div class="nx-keys" data-kind="signoff" data-size={size} data-confirming={confirming}>
          <span class="nx-confirm" role="group" aria-label={t(ask)}>
            <span class="nx-confirm-q">{t(ask)}</span>
            <button type="button" class={`nx-btn primary${sm}`} data-act="confirm" data-option={confirming} disabled={busy || !k} onClick={() => { if (k) void pressKey(target.id, k, onDone, guard); setConfirming(null); }}>{busy ? t("提交中…") : t("确定")}</button>
            <button type="button" class={`nx-btn ghost${sm}`} data-act="cancel" disabled={busy} onClick={() => setConfirming(null)}>{t("取消")}</button>
          </span>
        </div>
      );
    }
    return (
      <div class="nx-keys" data-kind="signoff" data-size={size}>
        {keys.map((k) => (
          <button key={`${k.act}:${k.label}`} type="button" data-act={k.act} data-option={k.answer} disabled={busy} title={k.why ? t(k.why) : undefined}
            class={`nx-btn${sm}${k.act === "deny" ? " ghost" : ""}`}
            onClick={() => { if (k.act === "option" && k.answer && needsConfirm(target, k.answer)) setConfirming(k.answer); else void pressKey(target.id, k, onDone, guard); }}>
            {busy && ph.k === "submitting" && ph.choice === k.choice && k.act === "deny" ? t("提交中…") : k.act === "option" ? k.label : t(k.label)}
            {hints && k.hint && <kbd class="nx-kbd" aria-hidden="true">{k.hint}</kbd>}
          </button>
        ))}
      </div>
    );
  }
  const { main } = dockKeys(target.limit, { mobile });
  return (
    <div class="nx-keys" data-size={size}>
      {main.map((k) => (
        <button key={k.act} type="button" data-act={k.act} disabled={busy || k.disabled} title={k.why ? t(k.why) : undefined} aria-disabled={k.disabled || undefined}
          class={`nx-btn${sm}${k.act === "allow" ? " primary" : k.act === "deny" ? " danger" : ""}`}
          onClick={() => void pressKey(target.id, k, onDone, guard)}>
          {busy && ph.k === "submitting" && ph.choice === k.choice && (k.act === "allow" || k.act === "deny") ? t("提交中…") : t(k.label)}
          {hints && k.hint && <kbd class="nx-kbd" aria-hidden="true">{k.hint}</kbd>}
        </button>
      ))}
    </div>
  );
}
