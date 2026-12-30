// 配对主机出同一份模型对比页。v1 没有脚本、表单、远程资源或任意 URL。
// model.invalid 仅作选择意图的编码，消费方拦截并以自己刚读到的目录复核。
import type { ProviderCatalog } from "./provider-catalog.ts";

const slug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const style = `<style>
:root{color-scheme:light dark;font:15px/1.5 system-ui;overflow-wrap:anywhere}
body{margin:0;background:Canvas;color:CanvasText}
main{max-width:34rem;margin:auto;padding:12px}
h1{font-size:1.1rem;margin:0}
p,span,small{font-size:.875rem;margin:4px 0 12px;color:color-mix(in srgb,CanvasText 75%,Canvas)}
a{display:block;min-height:48px;padding:12px 4px;cursor:pointer;color:LinkText;text-decoration:none;border-top:1px solid color-mix(in srgb,CanvasText 18%,Canvas)}
a:focus-visible,a:hover,a:active{background:color-mix(in srgb,LinkText 9%,Canvas)}
span,small{display:block;margin:2px 0 0}
</style>`;

export type DraftCatalog = Pick<ProviderCatalog, "codex" | "enabled">;

export function supportsDraftPage(catalog: DraftCatalog) {
  return catalog.enabled.codex && catalog.codex.models.some(m => slug.test(m.slug));
}

export function draftModelHtml({ codex }: DraftCatalog, en: boolean) {
  const title = en ? "Compare Codex models" : "对比 Codex 模型";
  const hint = en ? "Pick a model for this draft. Fast settings stay unchanged." : "点选模型填入本次草稿，Fast 设置保持不变。";
  const rows = codex.models.filter(m => slug.test(m.slug)).map(m => {
    const name = Bun.escapeHTML(m.displayName || m.slug);
    const preferred = m.slug === codex.defaultModel ? (en ? " · Default" : " · 默认") : "";
    const fast = m.fast ? (en ? "Supports Fast" : "支持 Fast")
      : m.fast === null ? (en ? "No Fast support" : "不支持 Fast") : (en ? "Fast unknown" : "Fast 能力未知");
    const efforts = m.efforts.length ? " · " + Bun.escapeHTML(m.efforts.join(" / ")) : "";
    return `<a href="https://model.invalid/pick/${m.slug}"><strong>${name}${preferred}</strong><span>${m.slug}</span><small>${fast}${efforts}</small></a>`;
  });
  return `${style}<main><h1>${title}</h1><p>${hint}</p><section>${rows.join("")}</section></main>`;
}

export async function draftModelResponse(req: Request, enabled: () => boolean, read: () => Promise<DraftCatalog>) {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  const fail = (status: number) => new Response(null, { status, headers });
  if (!enabled()) return fail(404);
  if (req.method !== "GET") return fail(405);
  const params = new URL(req.url).searchParams;
  if (params.get("v") !== "1") return fail(406);
  const catalog = await read();
  if (!enabled() || !supportsDraftPage(catalog)) return fail(404);
  const html = draftModelHtml(catalog, params.get("lang") === "en");
  const body = JSON.stringify({ version: 1, html });
  if (Buffer.byteLength(body) >= 65536) return fail(422);
  return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
}
