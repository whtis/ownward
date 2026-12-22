import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeLibraryFiles } from "./library-files.ts";

let data: string, id: string;
beforeEach(() => { data = mkdtempSync(join(tmpdir(), "library-test-")); id = crypto.randomUUID(); });
afterEach(() => rmSync(data, { recursive: true, force: true }));

function call(path = "", init: RequestInit = {}) {
  const url = new URL("http://localhost/api/library/files" + path);
  return routeLibraryFiles(new Request(url.href, init), url, data);
}
const upload = (offset: number, body: string, size = 6, name = "新 资料.zip", dedupe = false) =>
  call("/" + id + "?offset=" + offset + (dedupe ? "&dedupe=1" : ""), { method: "POST", body, headers: {
    "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(body)),
    "x-file-name": encodeURIComponent(name), "x-file-size": String(size),
  } });
const list = async () => (await (await call()).json() as any).files;

test("会话存入与已有手工上传逐字节去重，完整匹配才清理分块并返回已有文件", async () => {
  const name = "项目报告 (2).pdf", prefix = "a".repeat(512 * 1024), size = prefix.length + 1;
  const save = (offset: number, body: string) => upload(offset, body, size, name, true);
  const original = await (await upload(0, prefix + "a", size, name)).json() as any;
  id = crypto.randomUUID();
  expect(await (await save(0, prefix)).json()).toEqual({ ok: true, offset: prefix.length });
  expect(await list()).toEqual([original.file]);
  expect(await (await save(prefix.length, "a")).json()).toEqual({ ...original, duplicate: true });
  expect(existsSync(join(data, "library-files", id + ".part"))).toBe(false);
  expect(existsSync(join(data, "library-files", id))).toBe(false);
  expect((await save(prefix.length, "a")).status).toBe(409);
  expect(await (await save(0, prefix + "a")).json()).toEqual({ ...original, duplicate: true });
  expect(await list()).toEqual([original.file]);

  // 同名同大小但末字节不同须另存；相同内容改名或普通上传也保留。
  const changed = await (await save(0, prefix + "b")).json();
  expect(changed).toMatchObject({ ok: true, file: { id, name, size } });
  expect(await (await save(prefix.length, "b")).json()).toEqual(changed);
  expect((await save(prefix.length, "a")).status).toBe(409);
  id = crypto.randomUUID();
  expect((await upload(0, prefix + "a", size, "报告.pdf", true)).status).toBe(200);
  id = crypto.randomUUID();
  expect((await upload(0, prefix + "a", size, name)).status).toBe(200);
  expect(await list()).toHaveLength(4);
  expect(await (await call("/" + original.file.id + "/download")).text()).toBe(prefix + "a");
});

test("并发会话存入同名文件（含 NFC 与 NFD）只能提交一份；空文件也能去重", async () => {
  for (const body of ["123456", ""]) {
    const saved = await Promise.all(Array.from({ length: 4 }, (_, i) => {
      id = crypto.randomUUID();
      const name = "并发 Café.txt".normalize(i % 2 ? "NFC" : "NFD");
      return upload(0, body, body.length, name, true).then(r => r.json() as Promise<any>);
    }));
    expect(saved.every(r => r.ok && r.file.id === saved[0].file.id)).toBe(true);
    expect(saved.filter(r => r.duplicate === true)).toHaveLength(3);
  }
  expect(await list()).toHaveLength(2);
});

test("去重时同 ID 的并发重试和普通写入不能覆盖已保存文件", async () => {
  const original = id;
  await upload(0, "abcdef");
  id = crypto.randomUUID();
  const save = () => upload(0, "abcdef", 6, "新 资料.zip", true);
  const results = await Promise.all([save(), save(), upload(0, "abcdef")]);
  expect(await results[0].json()).toMatchObject({ duplicate: true, file: { id: original } });
  expect(results.slice(1).map(r => r.status)).toEqual([409, 409]);
  expect(await list()).toMatchObject([{ id: original }]);
  expect((await save()).status).toBe(200);
});

test("非本人、损坏或符号链接的记录不能成为去重候选", async () => {
  const root = join(data, "library-files");
  for (const kind of ["foreign", "short", "link", "broken"]) {
    id = crypto.randomUUID();
    await upload(0, "abcdef");
    const meta = join(root, id, "meta.json"), file = join(root, id, "content");
    if (kind === "foreign") writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), owner: crypto.randomUUID() }));
    if (kind === "short") writeFileSync(file, "abc");
    if (kind === "broken") writeFileSync(meta, "{");
    if (kind === "link") {
      unlinkSync(file);
      writeFileSync(join(data, "elsewhere"), "abcdef");
      symlinkSync(join(data, "elsewhere"), file);
    }
  }
  id = crypto.randomUUID();
  expect(await (await upload(0, "abcdef", 6, "新 资料.zip", true)).json()).toMatchObject({ ok: true, file: { id } });
  expect(await list()).toMatchObject([{ id }]);
});

test("只发布完整原件；允许逐块重试、拒绝跳块或覆盖，支持后缀和区间下载", async () => {
  expect((await upload(2, "x")).status).toBe(409);
  expect(await (await upload(0, "abc")).json()).toEqual({ ok: true, offset: 3 });
  expect(await list()).toEqual([]);
  expect((await call("/" + id + "/download")).status).toBe(404);
  expect((await upload(0, "abd")).status).toBe(409);
  expect((await upload(0, "abc")).status).toBe(200);
  expect((await upload(3, "def")).status).toBe(200);
  expect((await upload(3, "def")).status).toBe(200);
  expect((await upload(3, "zzz")).status).toBe(409);
  expect(await list()).toMatchObject([{ name: "新 资料.zip", size: 6, preview: "" }]);
  const path = "/" + id + "/download";
  const full = await call(path);
  expect(full.headers.get("content-disposition")).toContain("attachment; filename*=UTF-8''" + encodeURIComponent("新 资料.zip"));
  expect(await full.text()).toBe("abcdef");
  expect((await call("/" + id + "/preview")).status).toBe(415);
  for (const [range, content] of [["bytes=1-3","bcd"], ["bytes=4-","ef"], ["bytes=-1","f"]]) {
    const res = await call(path, { headers: { range } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe(content);
  }
  expect((await call(path, { headers: { range: "bytes=6-" } })).status).toBe(416);
});

test("只预览识别的媒体；归属不符和符号链接均不可见、不可续传或读取", async () => {
  expect((await upload(0, "GIF89a")).status).toBe(200);
  const preview = await call("/" + id + "/preview");
  expect(preview.headers.get("content-type")).toBe("image/gif");
  expect(await preview.text()).toBe("GIF89a");
  const dir = join(data, "library-files", id);
  const meta = join(dir, "meta.json");
  const original = readFileSync(meta, "utf8");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(original), owner: crypto.randomUUID() }));
  for (const reason of ["foreign", "linked"]) {
    if (reason === "linked") {
      writeFileSync(meta, original);
      unlinkSync(join(dir, "content"));
      writeFileSync(join(data, "other"), "secret");
      symlinkSync(join(data, "other"), join(dir, "content"));
    }
    expect(await list()).toEqual([]);
    expect((await upload(0, "GIF89a")).status).toBe(404);
    for (const action of ["preview", "download"]) expect((await call("/" + id + "/" + action)).status).toBe(404);
  }
});

test("文件名、上限与空文件", async () => {
  expect((await upload(0, "x", 1, "../a")).status).toBe(400);
  expect((await upload(0, "x", 1024 ** 3 + 1)).status).toBe(413);
  expect((await upload(0, "", 0)).status).toBe(200);
  expect(await (await call("/" + id + "/download")).text()).toBe("");
});


test("过期分块仅回收本实例未完成记录，实例标识丢失须显式失败", async () => {
  const root = join(data, "library-files");
  const expired = join(root, id + ".part");
  expect((await upload(0, "abc")).status).toBe(200);
  utimesSync(join(expired, "content"), 1, 1);
  id = crypto.randomUUID();
  const foreign = join(root, id + ".part");
  expect((await upload(0, "abc")).status).toBe(200);
  const meta = join(foreign, "meta.json");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), owner: crypto.randomUUID() }));
  utimesSync(join(foreign, "content"), 1, 1);
  expect(await list()).toEqual([]);
  expect(existsSync(expired)).toBe(false);
  expect(existsSync(foreign)).toBe(true);
  unlinkSync(join(root, "owner"));
  expect((await call()).status).toBe(500);
});
