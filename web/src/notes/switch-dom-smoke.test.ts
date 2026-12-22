// 切篇、保存、冲突回读的响应顺序由测试控制，避免靠闹钟碰竞态。
import { beforeEach, expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const { routes, until, calls } = useDomHarness();
const A = "/v/a.md", B = "/v/b.md";
const file = (path: string) => "/api/vault/file?path=" + encodeURIComponent(path);
const disk = (text: string, mtime = 1) => ({ ok: true, text, mtime });
const save = "/api/vault/save";
let s: typeof import("./store.ts");

beforeEach(async () => {
  s = await import("./store.ts");
  s.resetNotes();
  calls.length = 0;
  routes[file(A)] = disk("A");
  routes[file(B)] = disk("B");
  routes[save] = jsonRes({ ok: false, code: "VAULT_CONFLICT", mtime: 2 }, 409);
  await s.openNote(A);
});

test("冲突后最后一笔编辑立即切篇也保留，不自动覆盖磁盘", async () => {
  routes[file(A)] = disk("external edit", 2);
  s.setText("draft");
  await s.saveNote();
  expect(s.conflict.value?.kind).toBe("disk");
  s.setText("latest draft");
  await s.openNote(B);
  await s.openNote(A);
  expect(s.text.value).toBe("latest draft");
  expect(s.conflict.value?.kind).toBe("draft");
  expect(calls.filter((c) => c.url === save)).toHaveLength(1);
});

test("读取 B 期间仍在 A 输入，切回 A 能继续编辑", async () => {
  const opening = s.openNote(B);
  s.setText("late A edit");
  await opening;
  expect(s.text.value).toBe("B");
  await s.openNote(A);
  s.cancelTimers();
  expect(s.text.value).toBe("late A edit");
});

test("打开 B 后又选择未存的 A，B 的迟到响应不能抢走选择", async () => {
  const opening = s.openNote(B);
  s.setText("stay on A");
  await s.openNote(A);
  await opening;
  s.cancelTimers();
  expect(s.sel.value).toBe(A);
  expect(s.text.value).toBe("stay on A");
  expect(s.opening.value).toBeNull();
});

test("切篇过程中手动保存，旧回包不能删除后写的草稿", async () => {
  const pull = Promise.withResolvers<unknown>();
  const post = Promise.withResolvers<unknown>();
  routes[file(B)] = () => pull.promise;
  routes[save] = () => post.promise;
  const opening = s.openNote(B);
  s.setText("first");
  const saving = s.saveNote();
  s.setText("latest");
  pull.resolve(disk("B"));
  await Bun.sleep(0);
  routes[file(A)] = disk("first", 2);
  post.resolve({ ok: true, mtime: 2 });
  await Promise.all([opening, saving]);
  expect(s.sel.value).toBe(B);
  await s.openNote(A);
  s.cancelTimers();
  expect(s.text.value).toBe("latest");
  expect(s.mtime.value).toBe(2);
  expect(s.conflict.value).toBeNull();
});

test("旧篇的 409 回读迟到，不得将新篇设为冲突", async () => {
  const reload = Promise.withResolvers<unknown>();
  routes[file(A)] = () => reload.promise;
  s.setText("first");
  const saving = s.saveNote();
  await until(() => calls.filter((c) => c.url === file(A)).length === 2);
  routes[file(A)] = disk("external edit", 2);
  await s.openNote(B);
  reload.resolve(disk("external edit", 2));
  await saving;
  expect(s.sel.value).toBe(B);
  expect(s.conflict.value).toBeNull();
  expect(s.text.value).toBe("B");
});

test("同一篇重读较慢，保存完成后不能用先前的磁盘版本回滚", async () => {
  const reload = Promise.withResolvers<unknown>();
  routes[file(A)] = () => reload.promise;
  routes[save] = { ok: true, mtime: 2 };
  const opening = s.openNote(A);
  s.setText("saved while loading");
  await s.saveNote();
  reload.resolve(disk("A"));
  await opening;
  expect(s.text.value).toBe("saved while loading");
  expect(s.mtime.value).toBe(2);
  expect(s.dirty()).toBe(false);
});
