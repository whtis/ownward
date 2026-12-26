import { useLayoutEffect, useRef } from "preact/hooks";
import { privateShareTarget } from "../../../src/share-target.ts";

// 每个预览只处理自己的沙箱发来的消息，绝不把任意 iframe 的 URL 交给工作台打开。
export function useShareNavigation() {
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const follow = (event: MessageEvent) => {
      if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow || event.origin !== "null"
        || !privateShareTarget(frame.current.src, location.origin)
        || !navigator.userActivation?.isActive || event.data?.type !== "ownward:open-private-share") return;
      const path = privateShareTarget(event.data.path, location.origin);
      if (path) window.open(path, "_blank", "noopener,noreferrer");
    };
    window.addEventListener("message", follow);
    return () => window.removeEventListener("message", follow);
  }, []);
  return frame;
}
