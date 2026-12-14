import { afterEach, describe, expect, test } from "bun:test";
import { session, watchSession } from "./session.ts";
import {
  acceptOptimisticSend,
  beginOptimisticSend,
  clearOptimisticSend,
  resetOptimisticSendForTests,
  syncSessionFromWork,
} from "../work/session-optimistic.ts";

const origFetch = globalThis.fetch;

afterEach(() => {
  watchSession("");
  resetOptimisticSendForTests();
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

  test("空闲/归档长会话（omitted>0）乐观上屏：立即展示用户输入，接单转 running，失败回滚，服务端送达自动收敛", async () => {
    let phase: "idle" | "running" = "idle";
    globalThis.fetch = (async () => {
      if (phase === "idle") {
        return jsonRes({ messages: [{ role: "assistant", text: "旧结论" }], omitted: 200, turn: "idle" });
      }
      return jsonRes({
        messages: [{ role: "assistant", text: "旧结论" }, { role: "user", text: "归档追问" }],
        omitted: 201,
        turn: "running",
      });
    }) as typeof fetch;

    watchSession("arch-1");
    await Bun.sleep(15);
    expect(session.value?.dev?.turn).toBe("idle");
    expect(session.value?.dev?.messages).toHaveLength(1);

    // 1) 发送失败时彻底回滚，不留假成功
    expect(beginOptimisticSend("arch-1", "cm-fail", "会失败的话")).toBe(true);
    expect(session.value?.dev?.messages.map((m) => m.text)).toEqual(["旧结论", "会失败的话"]);
    clearOptimisticSend("arch-1", "cm-fail");
    expect(session.value?.dev?.messages.map((m) => m.text)).toEqual(["旧结论"]);
    expect(session.value?.dev?.turn).toBe("idle");

    // 2) 发送成功：0ms 显示用户消息 → 服务端接单切 running → 服务端真实消息回来收敛且不重复
    expect(beginOptimisticSend("arch-1", "cm-ok", "归档追问")).toBe(true);
    expect(session.value?.dev?.messages.at(-1)?.text).toBe("归档追问");
    acceptOptimisticSend("arch-1", "cm-ok");
    expect(session.value?.dev?.turn).toBe("running");

    // 即使旧快照先回来（omitted 未变），也不闪退回 idle
    phase = "running";
    syncSessionFromWork({
      items: [{ id: "arch-1", kind: "task", title: "t", who: {}, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: Date.now(), seen: true, fresh: false, acts: [] }],
      columns: {},
      generatedAt: new Date().toISOString(),
    } as any);
    await Bun.sleep(20);
    expect(session.value?.dev?.turn).toBe("running");
    expect(session.value?.dev?.messages.map((m) => m.text)).toEqual(["旧结论", "归档追问"]);
  });

  test("SSE work 推来 running 状态时立即唤醒处于空闲轮询中的会话，无需等 10 秒", async () => {
    let fetches = 0;
    let serverRunning = false;
    globalThis.fetch = (async () => {
      fetches++;
      return jsonRes({
        messages: serverRunning
          ? [{ role: "user", text: "启动了" }, { role: "thinking", text: "正在分析" }]
          : [{ role: "user", text: "启动了" }],
        turn: serverRunning ? "running" : "idle",
      });
    }) as typeof fetch;

    watchSession("wake-1");
    await Bun.sleep(15);
    expect(fetches).toBe(1);
    expect(session.value?.dev?.turn).toBe("idle");

    // 初始看板状态为 done：只记录基线签名，不触发首屏重复拉取
    syncSessionFromWork({
      items: [{ id: "wake-1", kind: "task", title: "t", who: {}, column: "done", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, seen: true, fresh: false, acts: [] }],
      columns: {},
      generatedAt: new Date().toISOString(),
    } as any);
    await Bun.sleep(15);
    expect(fetches).toBe(1);

    // 服务端转 running 并推送 work SSE：立刻触发一次拉取，无需等 10 秒
    serverRunning = true;
    syncSessionFromWork({
      items: [{ id: "wake-1", kind: "task", title: "t", who: {}, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: Date.now(), seen: true, fresh: false, acts: [] }],
      columns: {},
      generatedAt: new Date().toISOString(),
    } as any);
    await Bun.sleep(20);
    expect(fetches).toBe(2);
    expect(session.value?.dev?.turn).toBe("running");
    expect(session.value?.dev?.messages).toHaveLength(2);
  });
});
