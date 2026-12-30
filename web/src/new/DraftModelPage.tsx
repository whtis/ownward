import { useEffect, useRef, useState } from "preact/hooks";
import { trustedHostOrigin } from "./trusted-host.ts";
import { lang, t } from "../i18n.ts";
import { caps } from "./catalog.ts";

const anchor = /^a href="https:\/\/model\.invalid\/pick\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})"$/;
const tags = new Set(["main", "h1", "p", "strong", "span", "small", "section"]);

export const trustedDraftHost = trustedHostOrigin;

// 与原生壳共用 v1 白名单。先移除所有可导航的 href，再交给空白文档。
// allow-same-origin 只让父窗口接收点击，沙箱本身没有脚本、表单、弹窗或网络权限。
export function modelDocument(page: { version: number; html: string }, models: string[]) {
  if (page?.version !== 1 || typeof page.html !== "string" || new TextEncoder().encode(page.html).length >= 65536) return null;
  const parts = /^<style>([^<]*)<\/style>([\s\S]+)$/.exec(page.html);
  if (!parts?.[1] || /@import|url\s*\(|\\/i.test(parts[1])) return null;
  const [text, ...elements] = parts[2].split("<");
  const stack: string[] = [];
  let safe = text, count = 0;
  for (const element of elements) {
    const end = element.indexOf(">");
    if (end < 0) return null;
    let tag = element.slice(0, end);
    if (tag.startsWith("/")) {
      if (stack.pop() !== tag.slice(1)) return null;
    } else if (tags.has(tag)) {
      stack.push(tag);
    } else {
      const slug = anchor.exec(tag)?.[1];
      if (!slug || !models.includes(slug) || stack.includes("a")) return null;
      stack.push("a");
      tag = `a role="button" tabindex="0" data-pick="${slug}"`;
      count++;
    }
    if (stack.length > 16) return null;
    safe += "<" + tag + element.slice(end);
  }
  if (!count || stack.length) return null;
  return `<!doctype html><html lang="${lang}"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${parts[1]}</style>${safe}</html>`;
}

// 不依赖 Content-Length。分块或压缩响应也在传输中执行同一上限。
export async function readModelPage(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") return null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size >= 65536) return null;
      text += decoder.decode(value, { stream: true });
    }
    if (!trustedDraftHost()) return null;
    return modelDocument(JSON.parse(text + decoder.decode()), caps.value.caps.codex.models);
  } finally { void reader.cancel().catch(() => {}); }
}

export function DraftModelPage({ onPick, onBack }: { onPick: (slug: string) => void; onBack: () => void }) {
  const [doc, setDoc] = useState<string | null>();
  const latest = useRef({ onPick, onBack });
  latest.current = { onPick, onBack };
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); setDoc(null); }, 12000);
    void fetch(`/api/providers/draft-model-page?v=1&lang=${lang}`,
      { redirect: "error", mode: "same-origin", cache: "no-store", signal: controller.signal })
      .then(readModelPage)
      .catch(() => null)
      .then(result => { if (!controller.signal.aborted) setDoc(result); })
      .finally(() => clearTimeout(timer));
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return <>
    <button type="button" class="nx-btn" style={{ minHeight: 44 }} onClick={onBack}>{t("返回模型列表")}</button>
    {doc ? <iframe title={t("对比模型")} sandbox="allow-same-origin" referrerPolicy="no-referrer"
      style={{ border: 0, width: "100%", height: "min(330px, 50vh)", flexShrink: 0 }}
      srcDoc={doc} onLoad={event => {
        const frame = event.currentTarget;
        const content = frame.contentDocument;
        if (!content) { setDoc(null); return; }
        const select = (target: EventTarget | null) => {
          const slug = (target as Element)?.closest?.("a")?.dataset.pick;
          if (!frame.isConnected || !trustedDraftHost() || !slug || !caps.value.caps.codex.models.includes(slug)) { setDoc(null); return; }
          latest.current.onPick(slug);
        };
        content.addEventListener("click", e => {
          e.preventDefault();
          if (e.isTrusted && (e.target as Element)?.closest?.("a")) select(e.target);
        });
        content.addEventListener("keydown", e => {
          if (e.key === "Escape") { latest.current.onBack(); return; }
          if (e.isTrusted && (e.key === "Enter" || e.key === " ") && (e.target as Element)?.closest?.("a")) {
            e.preventDefault();
            select(e.target);
          }
        });
      }} /> : <p role="status">{doc === null ? t("对比页不可用，请返回模型列表。") : t("正在读取模型对比页…")}</p>}
  </>;
}
