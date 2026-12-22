// 从回复按钮、文件面板到真实分块路由。只替换浏览器的网络层，隔离根中校验入库原件。
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeLibraryFiles } from "../../../src/library-files.ts";
import { routeLocalFiles } from "../../../src/local-files.ts";
import { useDomHarness } from "../../test/dom-harness.ts";

const savedXhr = globalThis.XMLHttpRequest;
const sent: string[] = [];
let data: string, allowed: string, blocked: string, denied = false;
const name = "示例 (2).pdf";
const { act, h, mount, click, until, calls } = useDomHarness({
  cleanupEach: true,
  async fetch({ url, path }) {
    const target = new URL(url, location.origin);
    const req = new Request(target);
    if (path === "/api/library/files") return routeLibraryFiles(req, target, data);
    return await routeLocalFiles(req, target, {
      isLocal: true, tokenAuthed: false, ownsBrowserSession: () => true,
      hasBrowserSessionCookie: () => true, issuedHumanDenial: () => "test",
      resolveOpts: { allowedRoots: [allowed], dataRoot: data, configRoot: data, sourceRoot: data },
    }) ?? new Response(null, { status: 404 });
  },
});
class TestXHR {
  upload = {};
  headers = new Headers();
  open(method: string, uri: string) { this.method = method; this.uri = uri; }
  setRequestHeader(k: string, v: string) { this.headers.set(k, v); }
  async send(body: Blob) {
    sent.push(this.uri);
    this.headers.set("Content-Length", String(body.size));
    const url = new URL(this.uri, location.origin);
    const req = new Request(url, { method: this.method, body, headers: this.headers });
    const r = denied ? Response.json({ ok: false }, { status: 401 }) : await routeLibraryFiles(req, url, data);
    this.status = r.status;
    this.response = await r.json();
    this.onload();
  }
}

beforeEach(async () => {
  data = mkdtempSync(join(tmpdir(), "ownward-output-"));
  allowed = join(data, "work");
  blocked = join(data, "docs");
  mkdirSync(allowed);
  mkdirSync(blocked);
  for (const dir of [allowed, blocked]) writeFileSync(join(dir, name), "example");
  sent.length = calls.length = 0;
  denied = false;
  globalThis.XMLHttpRequest = TestXHR;
  (await import("../library/files-store.ts")).resetFilesStore();
  (await import("../side-pane/signals.ts")).closeAllSideTabs();
  (await import("./local-file-modal.ts")).closeLocalFile();
});
afterEach(() => {
  globalThis.XMLHttpRequest = savedXhr;
  rmSync(data, { recursive: true, force: true });
});

async function show(path: string) {
  const { Md } = await import("./bits.tsx");
  const { SidePaneHost } = await import("../side-pane/SidePane.tsx");
  const text = ':codex-file-citation{path="' + path + '" purpose="output"}\n\n[源文件](' + new URL("file://" + path).href + ')';
  const root = await mount(h("div", {}, h(Md, { text, outputFiles: true }),
    h(SidePaneHost, { wideTab: true, stageRef: { current: document.body } })));
  expect(sent).toHaveLength(0);
  await click('[data-file-purpose="output"]');
  await until(() => root.querySelector(".nx-lf-save, .nx-lf-state[data-tone=bad]"));
  return root;
}

const save = '[data-act="lf-save"]';
const confirm = '[data-act="lf-confirm-save"]';
const saved = '[data-act="lf-open-library"]';

test("工作区交付物需确认，按原件上传，普通引用不会继承存入动作", async () => {
  const { libraryFiles } = await import("../library/files-store.ts");
  const root = await show(join(allowed, name));
  await click(save);
  await click('[data-act="lf-cancel-save"]');
  expect(calls.some(c => c.path.endsWith("/download"))).toBe(false);
  expect(sent).toHaveLength(0);
  await click(save);
  await click(confirm);
  await until(() => root.querySelector(saved) && libraryFiles.value.length);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatch(/^\/api\/library\/files\/[a-f0-9-]+\?offset=0&dedupe=1$/);
  const record = libraryFiles.value[0]!;
  expect(record.name).toBe(name);
  expect(readFileSync(join(data, "library-files", record.id, "content"), "utf8")).toBe("example");
  await click("button.nx-local-file:not([data-file-purpose])");
  expect(root.querySelector(".nx-lf-save")).toBeNull();
  await click('[data-file-purpose="output"]');
  await click(save);
  await click(confirm);
  await until(() => root.textContent!.includes("未重复保存"));
  expect(libraryFiles.value).toHaveLength(1);
  await click(saved);
  expect(location.search).toBe("?tab=files");
});

test("目录外仅接受本人选择的同名文件，拒绝误选、取消与登录失效，不代读磁盘", async () => {
  const { libraryFiles } = await import("../library/files-store.ts");
  const root = await show(join(blocked, name));
  const pick = async (file: File) => {
    const input = root.querySelector("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  };
  await click(save);
  await pick(new File(["x"], "其他.pdf"));
  expect(root.textContent).toContain("文件名不符");
  expect(root.querySelector(confirm)).toBeNull();
  const file = new File(["picked"], name);
  await pick(file);
  await click('[data-act="lf-cancel-save"]');
  await pick(file);
  expect(sent).toHaveLength(0);
  denied = true;
  await click(confirm);
  await until(() => root.textContent!.includes("登录已失效"));
  expect(libraryFiles.value).toHaveLength(0);
  expect(root.querySelector(saved)).toBeNull();
  denied = false;
  await click(confirm);
  await until(() => libraryFiles.value.length);
  expect(readFileSync(join(data, "library-files", libraryFiles.value[0]!.id, "content"), "utf8")).toBe("picked");
  expect(calls.filter(c => c.url.startsWith("/api/local-files/")).map(c => c.path)).toEqual(["/api/local-files/preview"]);
});

test("预览后原件改变则停止存入，敏感目录拒绝时不引导选取", async () => {
  const path = join(allowed, name);
  const root = await show(path);
  await click(save);
  writeFileSync(path, "changed version");
  await click(confirm);
  await until(() => root.textContent!.includes("文件已变化"));
  expect(sent).toHaveLength(0);
  const { openSideFile } = await import("../side-pane/actions.ts");
  await act(() => { openSideFile(join(allowed, ".env"), { output: true }); });
  await until(() => root.querySelector(".nx-lf-state[data-tone=bad]"));
  expect(root.querySelector(save)).toBeNull();
  expect(root.querySelector("input[type=file]")).toBeNull();
});

test("系统选择器和旧文件名的 Unicode 组合形式不同也能复用已有记录", async () => {
  const { libraryFiles, saveOutputFile } = await import("../library/files-store.ts");
  const name = "Café.pdf";
  writeFileSync(join(blocked, name), "original");
  const root = await show(join(blocked, name));
  await saveOutputFile(new File(["original"], name), () => {});
  const input = root.querySelector("input[type=file]")!;
  Object.defineProperty(input, "files", { value: [new File(["original"], name.normalize("NFD"))] });
  await act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  await click(confirm);
  await until(() => root.textContent!.includes("未重复保存"));
  expect(libraryFiles.value.map(f => f.name)).toEqual([name]);
});

test("弹窗同样提供存入，正常分块不影响手工上传", async () => {
  const { openLocalFile } = await import("./local-file-modal.ts");
  const { LocalFileDialog } = await import("./LocalFileDialog.tsx");
  const { libraryFiles, enqueue } = await import("../library/files-store.ts");
  const path = join(allowed, name);
  const bytes = new Uint8Array(4 * 1024 ** 2 + 2);
  writeFileSync(path, bytes);
  openLocalFile(path, { modal: true, output: true });
  const root = await mount(h(LocalFileDialog, {}));
  await click(await until(() => root.querySelector(save)));
  await click(confirm);
  await until(() => libraryFiles.value.length);
  expect(sent.map(uri => uri.split("?")[1])).toEqual(["offset=0&dedupe=1", "offset=4194304&dedupe=1"]);
  enqueue([new File([bytes], name)]);
  await until(() => libraryFiles.value.length === 2);
  expect(sent.slice(2).map(uri => uri.split("?")[1])).toEqual(["offset=0", "offset=4194304"]);
});
