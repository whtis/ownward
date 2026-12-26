// ＋ 新建（左轨底部的 ＋，快捷键 N）：像 IM 选联系人——搜索框 + 主助手 / 角色（项目 Owner / 领域 / 跨项目）/ 随便问 / 指定目录。
// 选完不弹新窗口：中间栏进「草稿态」（地址 item=new:<对象>），输入框就是工作页那个 Composer，发出去才有会话（同旧 web/newsession.js）。
// ↑↓ 在候选里移动，Enter 选中，Esc 关。
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { workItems } from "../state/work.ts";
import { roleHue } from "../roles/model.ts";
import { roles, rolesError } from "../roles/store.ts";
import { RoleAv } from "../roles/bits.tsx";
import { contactGroups, draftItemId, type Contact } from "./contacts.ts";
// 开关在 picker-state.ts（随主包）；本文件由 app.tsx 按需 import()。new.css 由 app.tsx 静态带进 main.css（chunk 里 import 的 CSS 会被拆成没人加载的 chunk-*.css）
import { closePicker, openPicker, pickerOpen } from "./picker-state.ts";
import { keyboardPick } from "./picker-open.ts";
import { assistantName, assistantInitial } from "../state/assistant-name.ts";

export { closePicker, openPicker, pickerOpen };

export function pickContact(c: Contact, keyboard = false) {
  closePicker();
  navigate({ tab: "work", item: draftItemId(c.key), view: null, drawer: null, turn: null });
  if (keyboard) keyboardPick.value = route.peek();
  if (c.key === "assistant") queueMicrotask(() => dispatchEvent(new CustomEvent("nx-assistant-home")));
}

function ContactAv({ c }: { c: Contact }) {
  if (c.key === "assistant") return <RoleAv name={assistantInitial()} kind="assistant" size={34} />;
  if (c.key === "dir") return <RoleAv name="?" kind={c.key} size={34} />;
  return <RoleAv name={c.name} color={roleHue((c as Extract<Contact, { role: unknown }>).role)} size={34} />;
}

export function NewPicker() {
  const [q, setQ] = useState(""), [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const open = pickerOpen.value;
  useLayoutEffect(() => {
    if (!open) return;
    setQ(""); setSel(0); input.current?.focus();
    // 焦点不在搜索框（点过列表）时 Esc 也要能关
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") closePicker(); };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [open]);
  if (!open) return null;
  const recent = (workItems.value?.items || []).map((x) => ({ roleName: x.who?.roleName, lastAt: x.lastAt }));
  const groups = contactGroups(roles.value, recent, q);
  const flat = groups.flatMap((g) => g.items);
  const cur = Math.min(sel, Math.max(0, flat.length - 1));
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); closePicker(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setSel((cur + 1) % Math.max(1, flat.length)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((cur - 1 + flat.length) % Math.max(1, flat.length)); }
    else if (e.key === "Enter" && flat[cur]) { e.preventDefault(); pickContact(flat[cur], true); }
  };
  let i = -1;
  return (
    <div class="nx-overlay" onClick={(e) => { if (e.target === e.currentTarget) closePicker(); }}>
      <div class="nx-picker" role="dialog" aria-modal="true" aria-label={t("新建")}>
        <div class="nx-picker-h"><b>{t("新建")}</b><span class="nx-dim">{t("跟谁说")}</span><span class="nx-spacer" />
          <DialogCloseButton onClick={closePicker} /></div>
        <input ref={input} class="nx-search" type="search" value={q} placeholder={t("找角色：名字 / 项目")} aria-label={t("搜索联系人")} spellcheck={false} autocomplete="off"
          onInput={(e) => { setQ((e.target as HTMLInputElement).value); setSel(0); }} onKeyDown={onKey} />
        <div class="nx-picker-list" role="listbox" aria-label={t("联系人")}>
          {groups.map((g) => (
            <section key={g.key} class="nx-picker-grp">
              <div class="nx-picker-sec">{t(g.label)}<span class="mono">{g.key === "assistant" || g.key === "other" ? "" : g.items.length}</span></div>
              {g.items.map((c) => {
                const on = ++i === cur;
                return (
                  <button key={c.key} type="button" role="option" aria-selected={on} class="nx-contact" data-on={on ? "true" : undefined} data-key={c.key}
                    onMouseEnter={() => setSel(flat.indexOf(c))} onClick={(e) => pickContact(c, e.detail === 0)}>
                    <ContactAv c={c} />
                    <span class="nx-contact-t"><span class="nx-contact-n">{c.key === "assistant" ? assistantName() : t(c.name)}</span><span class="nx-contact-s">{c.key.startsWith("role:") ? c.sub : t(c.sub)}</span></span>
                  </button>
                );
              })}
            </section>
          ))}
          {!roles.value && !rolesError.value && <div class="nx-state" data-state="loading">{t("正在载入角色…")}</div>}
          {rolesError.value && <div class="nx-state" data-state="error">{t("角色列表没拉到：{0}", rolesError.value)}</div>}
          {roles.value && q.trim() && !flat.some((c) => c.key.startsWith("role:")) && <div class="nx-dim nx-picker-none">{t("没有叫「{0}」的角色", q.trim())}</div>}
        </div>
        <div class="nx-picker-f nx-dim">{t("↑↓ 选择 · Enter 进入 · Esc 关闭")}<span class="nx-spacer" /><span class="nx-picker-links">
          <a class="nx-link" href="?tab=work&item=roles" onClick={(e) => { e.preventDefault(); closePicker(); navigate({ tab: "work", item: "roles", view: null, drawer: null, turn: null }); }}>{t("管理角色")}</a>
          <a class="nx-link" href={`?tab=work&item=${encodeURIComponent("role:+new")}`} onClick={(e) => { e.preventDefault(); closePicker(); navigate({ tab: "work", item: "role:+new", view: null, drawer: null, turn: null }); }}>{t("新建角色")}</a></span></div>
      </div>
    </div>
  );
}
