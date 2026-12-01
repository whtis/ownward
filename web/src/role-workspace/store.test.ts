import { expect, test } from "bun:test";
import { signal } from "@preact/signals";
import type { getJSON } from "../api.ts";
import { createSessionStore, type SessionListState } from "./store.ts";
import type { RoleSession, RoleSessionsResponse, RoleSummary } from "./types.ts";
const row = (id: string, roleId = "r"): RoleSession => ({ id, roleId, project: "p", title: id, askTitle: "", providerId: "claude", status: "running", uncertain: false, runnerState: { pending: [], turn: "running" }, startedAt: "", lastAt: 1, msgs: 0, last: "", archived: false });
const response = (items: RoleSession[], nextCursor: string | null = null): RoleSessionsResponse => ({ ok: true, items, nextCursor, total: 121, roles: [{ roleId: "r", roleName: "Role", total: 121, running: 3, pending: 1, lastAt: 1, last: "" }] });

test("a late role A response cannot overwrite role B even if fetch ignores abort", async () => {
  const pending: { resolve: (value: RoleSessionsResponse) => void; signal?: AbortSignal | null }[] = [];
  const store = createSessionStore(((_url: string, init?: RequestInit) => new Promise((resolve) => pending.push({ resolve, signal: init?.signal }))) as typeof getJSON);
  const a = store.load("role:a"), b = store.load("role:b");
  expect(pending[0]!.signal?.aborted).toBe(true);
  pending[1]!.resolve(response([row("b", "b")])); await b;
  pending[0]!.resolve(response([row("a", "a")])); await a;
  expect(store.state.value.key).toBe("role:b");
  expect(store.state.value.items.map((r) => r.id)).toEqual(["b"]);
});
test("role filtering, search and cursor are real API parameters; paging dedupes and exposes full total", async () => {
  const urls: URL[] = [];
  const store = createSessionStore((async (url: string) => {
    const u = new URL(url, "http://localhost"); urls.push(u);
    return u.searchParams.has("cursor") ? response([row("b"), row("c")]) : response([row("a"), row("b")], "opaque value");
  }) as typeof getJSON);
  // 先来一份未归档、无搜索的全量视图：这是角色摘要 / mainTaskId 的唯一来源
  await store.load("role:exact/a");
  expect(urls[0]!.searchParams.get("role")).toBe("exact/a");
  expect(store.summaries.value[0]!.total).toBe(121);
  await store.load("role:exact/a", "weekly plan");
  expect(urls[1]!.searchParams.get("q")).toBe("weekly plan");
  // 未归档不传 includeArchived，也不传 archived（两栏各查半边，不混在一起）
  expect(urls[1]!.searchParams.get("includeArchived")).toBeNull();
  expect(urls[1]!.searchParams.get("archived")).toBeNull();
  // 搜索只改列表，不覆盖角色摘要
  expect(store.summaries.value[0]!.total).toBe(121);
  await store.load("role:exact/a", "weekly plan", true);
  expect(urls[2]!.searchParams.get("cursor")).toBe("opaque value");
  expect(urls[2]!.searchParams.get("archived")).toBeNull();
  expect(store.state.value.items.map((r) => r.id)).toEqual(["a", "b", "c"]);
  expect(store.state.value.total).toBe(121);
  expect(store.summaries.value[0]!.total).toBe(121);
});
test("the archived tab asks for archived=1 only; its response cannot be mistaken for the active list", async () => {
  const urls: URL[] = [];
  const store = createSessionStore((async (url: string) => {
    const u = new URL(url, "http://localhost"); urls.push(u);
    return response([row("old")]);
  }) as typeof getJSON);
  await store.load("role:r");
  await store.load("role:r", "", false, true);
  expect(urls[1]!.searchParams.get("archived")).toBe("1");
  expect(urls[1]!.searchParams.get("includeArchived")).toBeNull();
  expect(store.state.value.archived).toBe(true);
  expect(store.state.value.items.map((r) => r.id)).toEqual(["old"]);
  await store.load("role:r");
  expect(store.state.value.archived).toBe(false);
});
test("archive / search responses never overwrite role summaries; only the full active view does", async () => {
  const summaries = signal<RoleSummary[]>([]);
  let roles: RoleSummary[] = [{ roleId: "r", roleName: "Role", total: 9, running: 2, pending: 1, lastAt: 1, last: "" }];
  const store = createSessionStore((async () => ({ ok: true, items: [row("a")], nextCursor: null, total: 9, roles })) as typeof getJSON, summaries);
  await store.load("role:r");
  expect(summaries.value[0]!.total).toBe(9);
  roles = [];   // 服务端在 archive=1 / q 时只回筛出来的那半边摘要
  await store.load("role:r", "weekly");
  expect(summaries.value[0]!.total).toBe(9);
  await store.load("role:r", "", false, true);
  expect(summaries.value[0]!.total).toBe(9);
});
test("switching the archive filter cancels a late response from the other filter", async () => {
  const pending: { resolve: (value: RoleSessionsResponse) => void; signal?: AbortSignal | null }[] = [];
  const store = createSessionStore(((_url: string, init?: RequestInit) => new Promise((resolve) => pending.push({ resolve, signal: init?.signal }))) as typeof getJSON);
  const active = store.load("role:r");
  const archived = store.load("role:r", "", false, true);
  expect(pending[0]!.signal?.aborted).toBe(true);
  pending[1]!.resolve(response([row("old")])); await archived;
  pending[0]!.resolve(response([row("live")])); await active;
  expect(store.state.value.archived).toBe(true);
  expect(store.state.value.items.map((r) => r.id)).toEqual(["old"]);
});
test("refresh failures keep prior rows with a visible error; switching role clears stale rows", async () => {
  let fail = false;
  const store = createSessionStore((async () => { if (fail) throw new Error("offline"); return response([row("a")]); }) as typeof getJSON);
  await store.load("role:r"); fail = true; await store.load("role:r");
  expect(store.state.value.items[0]!.id).toBe("a");
  expect(store.state.value.error).toBe("offline");
  await store.load("builtin:unassigned");
  expect(store.state.value.items).toEqual([]);
  expect(store.state.value.loaded).toBe(false);
});
test("cancel on unmount prevents a late response from mutating the list", async () => {
  let resolve!: (value: RoleSessionsResponse) => void;
  const store = createSessionStore((() => new Promise((res) => { resolve = res; })) as typeof getJSON);
  const promise = store.load("role:r"); store.cancel(); resolve(response([row("a")])); await promise;
  expect(store.state.value.items).toEqual([]);
});

test("a live refresh revalidates every loaded page and retains older loaded sessions when a new first row arrives", async () => {
  const original = Array.from({ length: 90 }, (_, n) => row(String(n)));
  let current = original;
  const urls: string[] = [];
  const store = createSessionStore((async (url: string) => {
    urls.push(url);
    const start = Number(new URL(url, "http://localhost").searchParams.get("cursor") || 0);
    const page = current.slice(start, start + 30);
    return response(page, start + 30 < current.length ? String(start + 30) : null);
  }) as typeof getJSON);
  await store.load("role:r"); await store.load("role:r", "", true);
  expect(store.state.value.items).toHaveLength(60);
  current = [row("new-first"), ...original];
  await store.load("role:r");
  expect(store.state.value.items[0]?.id).toBe("new-first");
  expect(store.state.value.items.some((item) => item.id === "59")).toBe(true);
  expect(new Set(store.state.value.items.map((item) => item.id)).size).toBe(store.state.value.items.length);
  expect(store.state.value.nextCursor).toBe("90");
  await store.load("role:r", "", true);
  expect(store.state.value.items.at(-1)?.id).toBe("89");
  expect(store.state.value.nextCursor).toBeNull();
});

test("refresh does not truncate loaded pages when the previous oldest task is promoted to the first page", async () => {
  const original = Array.from({ length: 90 }, (_, n) => row(String(n)));
  let current = original;
  const store = createSessionStore((async (url: string) => {
    const start = Number(new URL(url, "http://localhost").searchParams.get("cursor") || 0);
    return response(current.slice(start, start + 30), start + 30 < current.length ? String(start + 30) : null);
  }) as typeof getJSON);
  await store.load("role:r"); await store.load("role:r", "", true);
  current = [original[59]!, ...original.filter((item) => item.id !== "59")];
  await store.load("role:r");
  expect(store.state.value.items).toHaveLength(60);
  expect(store.state.value.items[0]?.id).toBe("59");
  expect(store.state.value.items.some((item) => item.id === "58")).toBe(true);
  expect(store.state.value.nextCursor).toBe("60");
});

test("unarchived unfiltered load syncs onFullView and summaries; filtered or archived loads never overwrite them", async () => {
  const synced: SessionListState[] = [];
  const summaries = signal<RoleSummary[]>([]);
  const store = createSessionStore((async (url: string) => {
    const q = new URL(url, "http://localhost").searchParams;
    if (q.get("archived") === "1" || q.get("q")) return { ok: true, items: [], nextCursor: null, total: 1, independentTotal: 1, roles: [] };
    return { ...response([row("t1"), row("t2")]), total: 4, independentTotal: 3 };
  }) as typeof getJSON, summaries, 30, (full) => synced.push(full));

  await store.load("role:r", "", false, false);
  expect(synced).toHaveLength(1);
  expect(synced[0]!.independentTotal).toBe(3);
  expect(synced[0]!.items).toHaveLength(1);
  expect(summaries.value[0]?.roleId).toBe("r");

  await store.load("role:r", "foo", false, false);
  await store.load("role:r", "", false, true);
  expect(synced).toHaveLength(1);
  expect(summaries.value[0]?.roleId).toBe("r");
});
