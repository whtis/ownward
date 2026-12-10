import type { Cdp } from "./cdp.ts";

/** Only run on the disposable onboarding fixture. Adoption writes a real task. */
export async function verifyImportedObservation(cdp: Cdp, base: string, roleId: string, sessionId: string, viewport: { width: number; height: number }) {
  const key = "cc:" + sessionId;
  const row = '[data-kind="cc"][data-observation-id=' + JSON.stringify(key) + ']';
  const visible = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length)`;
  async function until(expr: string, label: string) {
    for (let i = 0; i < 160; i++) {
      if (await cdp.ev<boolean>(`!!(${expr})`)) return;
      await Bun.sleep(100);
    }
    throw new Error(`@${viewport.width} ${label}`);
  }
  async function click(selector: string) {
    await until(visible(selector), selector);
    await cdp.ev(`${visible(selector)}.click()`);
  }
  const phone = viewport.width <= 640;
  await cdp.open(base + "/?tab=work" + (phone ? "" : "&item=assistant"), { ...viewport, waitMs: 100 });
  if (phone) {
    await click("#nx-rw-tab-observe");
  } else {
    await click('.nx-rail.nx-sidebar .nx-sb-view-trigger[data-act="sb-view-menu"]');
    await click('.nx-rail.nx-sidebar .nx-sb-view-menu [data-scope-opt="observe"]');
  }
  await click((phone ? "#nx-rw-pane-observe " : ".nx-rail.nx-sidebar ") + row);
  await until(`${visible(".nx-observe .nx-chat")}?.textContent.includes("Import smoke conversation")`, "global observation lacks transcript");
  await cdp.open(base + "/?tab=roles&item=" + encodeURIComponent("role-chat:" + roleId), { ...viewport, waitMs: 100 });
  const roleRow = '[data-role-observe=' + JSON.stringify(roleId) + '] ' + row;
  await until(`${visible(roleRow)}?.textContent.includes("Claude Code")`, "role session lacks provider");
  await click(roleRow);
  await until(`${visible(".nx-observe .nx-chat")}?.textContent.includes("Import smoke conversation")`, "role observation lacks transcript");
  await click(".nx-observe .nx-status-acts button");
  await until(`new URLSearchParams(location.search).get("item") !== ${JSON.stringify(key)} && !document.querySelector(".nx-observe")`, "takeover did not open task");
  const taskId = await cdp.ev<string>('new URLSearchParams(location.search).get("item")');
  const card = await fetch(base + "/api/work/items/" + encodeURIComponent(taskId)).then((r) => r.json()) as { card?: { who?: { roleId?: string } }; item?: { roleId?: string } };
  if ((card.item?.roleId ?? card.card?.who?.roleId) !== roleId) throw new Error("adopted task missing project role");
}
