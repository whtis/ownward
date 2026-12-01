import { afterEach, describe, expect, test } from "bun:test";
import { session, watchSession } from "./session.ts";

const origFetch = globalThis.fetch;

afterEach(() => {
  watchSession("");
  globalThis.fetch = origFetch;
});

function jsonRes(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("watchSession 切换与缓存", () => {
  test("切到新会话立即取消旧会话未完成请求，不再阻塞等待", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (res: Response) => void>();
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const id = new URL(url, "http://localhost").searchParams.get("id") || "";
      signals.set(id, init?.signal ?? undefined);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        resolvers.set(id, resolve);
      });
    }) as typeof fetch;

    watchSession("slow-a");
    expect(signals.has("slow-a")).toBe(true);
    expect(signals.get("slow-a")?.aborted).toBe(false);

    // 旧请求仍在路上时切到 fast-b：应立刻 abort slow-a 并立即发出 fast-b
    watchSession("fast-b");
    expect(signals.get("slow-a")?.aborted).toBe(true);
    expect(signals.has("fast-b")).toBe(true);

    resolvers.get("fast-b")?.(jsonRes({ messages: [{ role: "assistant", text: "from b" }], turn: "idle" }));
    await Bun.sleep(10);
    expect(session.value?.id).toBe("fast-b");
    expect(session.value?.dev?.messages?.[0]?.text).toBe("from b");
  });

  test("切回近期看过的会话立即命中内存缓存展示，同时后台静默刷新", async () => {
    let bCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const id = new URL(url, "http://localhost").searchParams.get("id") || "";
      if (id === "sess-b") {
        bCalls++;
        if (bCalls === 2) await Bun.sleep(20);
        return jsonRes({ messages: [{ role: "assistant", text: `b-v${bCalls}` }], turn: "idle" });
      }
      return jsonRes({ messages: [{ role: "assistant", text: "a-v1" }], turn: "idle" });
    }) as typeof fetch;

    watchSession("sess-b");
    await Bun.sleep(10);
    expect(session.value?.dev?.messages?.[0]?.text).toBe("b-v1");

    watchSession("sess-a");
    await Bun.sleep(10);
    expect(session.value?.id).toBe("sess-a");

    // 切回 sess-b：同步瞬间就应有上次缓存的 b-v1（不再闪白 dev=null）
    watchSession("sess-b");
    expect(session.value?.id).toBe("sess-b");
    expect(session.value?.dev?.messages?.[0]?.text).toBe("b-v1");

    // 后台刷新完成后自动更新到 b-v2
    await Bun.sleep(35);
    expect(session.value?.dev?.messages?.[0]?.text).toBe("b-v2");
  });
});
