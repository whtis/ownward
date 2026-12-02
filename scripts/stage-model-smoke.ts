import type { Cdp } from "./cdp.ts";

/** Exercise the draft picker without sending a message or dispatching a real task. */
export async function draftModelCheck(cdp: Cdp): Promise<string | undefined> {
  const before = await cdp.ev<string>("fetch('/api/state').then(r => r.json()).then(s => JSON.stringify(s.activeEngine || {}))");
  const result = await cdp.ev<string>(`(async () => {
    const pick = async predicate => {
      for (let i = 0; i < 100; i++) {
        const el = predicate();
        if (el) return el;
        await new Promise(r => setTimeout(r, 50));
      }
    };
    const chip = document.querySelector('.nx-draft .nx-etp-trigger');
    if (!chip) return '新会话草稿缺少模型入口';
    chip.click();
    const provider = await pick(() => document.querySelector('.nx-etp-pop [role=tab][title=Claude]') ||
      document.querySelector('.nx-etp-pop [role=tab]:nth-child(2)'));
    if (!provider) return '草稿模型菜单没有可选引擎';
    provider.click();
    if (!await pick(() => provider.getAttribute('aria-selected') === 'true'))
      return '引擎标签未切换';
    const model = await pick(() => [...document.querySelectorAll('.nx-etp-models [role=option]')].slice(1)
      .find(el => el.getAttribute('aria-selected') !== 'true'));
    if (!model) return '未找到可切换的模型';
    const label = model.querySelector('.nx-etp-model-t').textContent;
    model.click();
    if (!await pick(() => chip.textContent.includes(label) && !document.querySelector('.nx-etp-pop')))
      return '本次发送的模型没有更新';
    return '';
  })()`);
  if (result) return result;
  const after = await cdp.ev<string>("fetch('/api/state').then(r => r.json()).then(s => JSON.stringify(s.activeEngine || {}))");
  if (before !== after) return "会话卡修改了侧栏的默认模型";
}
