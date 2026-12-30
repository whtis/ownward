// 主机提供的纯只读共享页容器（额度说明 / 模型能力详情 / 会话分叉说明）。
// 按需懒加载，绝不进入 main.js；严格执行 v1 无属性排版标签白名单，拒绝任何链接、脚本、表单或外链。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { trustedHostOrigin } from "./trusted-host.ts";
import { lang, t } from "../i18n.ts";

export type HostInfoKind = "quota-guide" | "model-capabilities" | "fork-guide";

const READONLY_TAGS = new Set(["main", "h1", "h2", "p", "strong", "span", "small", "section"]);
const QUOTA_PROVIDERS = new Set(["claude", "codex", "agy"]);
const CAP_PROVIDERS = new Set(["claude", "codex", "agy", "codebuddy", "pi"]);
const FORK_PROVIDERS = new Set(["codex", "claude", "pi"]);
const FORK_TIERS = new Set(["priority", "default"]);

export function hostInfoEndpoint(kind: HostInfoKind, provider?: string, tier?: string): string | null {
  const base = kind === "quota-guide"
    ? "/api/providers/quota-guide-page"
    : kind === "model-capabilities"
      ? "/api/providers/model-capabilities-page"
      : kind === "fork-guide"
        ? "/api/providers/fork-guide-page"
        : null;
  if (!base) return null;
  const q = new URLSearchParams({ v: "1", lang });
  if (provider) {
    const allowed = kind === "quota-guide"
      ? QUOTA_PROVIDERS
      : kind === "model-capabilities"
        ? CAP_PROVIDERS
        : FORK_PROVIDERS;
    if (!allowed.has(provider)) return null;
    q.set("provider", provider);
  }
  if (tier) {
    if (kind !== "fork-guide" || !FORK_TIERS.has(tier)) return null;
    q.set("tier", tier);
  }
  return `${base}?${q.toString()}`;
}

export function readOnlyDocument(page: { version: number; html: string }): string | null {
  if (page?.version !== 1 || typeof page.html !== "string" || new TextEncoder().encode(page.html).length >= 65536) return null;
  const parts = /^<style>([^<]*)<\/style>([\s\S]+)$/.exec(page.html);
  if (!parts?.[1] || /@import|url\s*\(|\\/i.test(parts[1])) return null;
  const [text, ...elements] = parts[2].split("<");
  const stack: string[] = [];
  let safe = text;
  let seen = 0;
  for (const element of elements) {
    const end = element.indexOf(">");
    if (end < 0) return null;
    const tag = element.slice(0, end);
    if (tag.startsWith("/")) {
      if (stack.pop() !== tag.slice(1)) return null;
    } else if (READONLY_TAGS.has(tag)) {
      stack.push(tag);
      seen++;
    } else {
      return null;
    }
    if (stack.length > 16) return null;
    safe += "<" + tag + element.slice(end);
  }
  if (!seen || stack.length) return null;
  return `<!doctype html><html lang="${lang}"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${parts[1]}</style>${safe}</html>`;
}

export async function readInfoPage(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") return null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size >= 65536) return null;
      text += decoder.decode(value, { stream: true });
    }
    if (!trustedHostOrigin()) return null;
    return readOnlyDocument(JSON.parse(text + decoder.decode()));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function HostInfoPage({
  kind,
  provider,
  tier,
  title,
  backLabel,
  onBack,
  onClose,
  onLayout,
}: {
  kind: HostInfoKind;
  provider?: string;
  tier?: "priority" | "default";
  title?: string;
  backLabel?: string;
  onBack?: () => void;
  onClose?: () => void;
  onLayout?: () => void;
}) {
  const [doc, setDoc] = useState<string | null>();
  const handleBack = onBack ?? onClose ?? (() => {});
  const resolvedTitle = title ?? t("分叉说明");
  const resolvedBack = backLabel ?? t("返回分叉确认");
  const latestBack = useRef(handleBack);
  latestBack.current = handleBack;
  const latestLayout = useRef(onLayout);
  latestLayout.current = onLayout;

  useLayoutEffect(() => {
    latestLayout.current?.();
  }, [doc]);

  useEffect(() => {
    const url = hostInfoEndpoint(kind, provider, tier);
    if (!url || !trustedHostOrigin()) {
      setDoc(null);
      return;
    }
    setDoc(undefined);
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); setDoc(null); }, 12000);
    void fetch(url, { redirect: "error", mode: "same-origin", cache: "no-store", signal: controller.signal })
      .then(readInfoPage)
      .catch(() => null)
      .then((result) => { if (!controller.signal.aborted) setDoc(result); })
      .finally(() => clearTimeout(timer));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [kind, provider, tier]);

  return <>
    <button type="button" class="nx-btn" data-act={`${kind}-back`} style={{ minHeight: 44 }} onClick={handleBack}>{resolvedBack}</button>
    {doc ? (
      <iframe
        title={resolvedTitle}
        data-host-info={kind}
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        style={{ border: 0, width: "100%", height: "min(330px, 50vh)", flexShrink: 0 }}
        srcDoc={doc}
        onLoad={(event) => {
          const content = event.currentTarget.contentDocument;
          if (!content) return;
          content.addEventListener("keydown", (e) => {
            if (e.key === "Escape") latestBack.current();
          });
        }}
      />
    ) : (
      <p role="status">
        {doc === null ? t("详情页不可用，请返回原视图。") : t("正在读取详情页…")}
      </p>
    )}
  </>;
}
