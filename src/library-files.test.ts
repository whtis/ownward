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
const upload = (offset: number, body: string, size = 6, name = "新 资料.zip") =>
  call("/" + id + "?offset=" + offset, { method: "POST", body, headers: {
    "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(body)),
    "x-file-name": encodeURIComponent(name), "x-file-size": String(size),
  } });
const list = async () => (await (await call()).json() as any).files;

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
