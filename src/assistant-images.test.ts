// 主助手收图（2026-11-05 用户点名：主会话 / 角色直派都发不了图）与可配置名字。
// 图是给接手角色的：收的时候校验 + 落盘，线程只记文件名；派发 / 追加 / 重发时再读出来。读不到就报错，不悄悄少转一张。
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { assistantImageFile, assistantImagesOf, assistantUploadsOf, dispatchToRole, loadAssistantImages, loadAssistantUploads, saveAssistantImages } from "./assistant.ts";
import { sealUploadScope, stageUpload } from "./session-uploads.ts";
import { assistantName } from "./assistant-name.ts";

const roots: string[] = [];
const mk = () => { const r = mkdtempSync(join(tmpdir(), "ownward-as-img-")); roots.push(r); return r; };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

// 1×1 透明 PNG / 最小 JPEG 头
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]).toString("base64");

describe("assistantName", () => {
  test("缺省 Ownward；配了就用，空白压成一个、截到 40 字；不是字符串当没配", () => {
    expect(assistantName({})).toBe("Ownward");
    expect(assistantName({ assistant: { name: "  Tis 的工作伙伴 " } })).toBe("Tis 的工作伙伴");
    expect(assistantName({ assistant: { name: "a\n\n b" } })).toBe("a b");
    expect(assistantName({ assistant: { name: "x".repeat(60) } })).toHaveLength(40);
    expect(assistantName({ assistant: { name: "   " } })).toBe("Ownward");
    expect(assistantName({ assistant: { name: 42 } })).toBe("Ownward");
  });
});

describe("附图落盘与读回", () => {
  test("合法图落到 assistant/images/<消息id>-<序号>.<ext>，读回来字节不变", () => {
    const root = mk();
    const r = saveAssistantImages("mabc123-x1y2z", [{ media_type: "image/png", data: PNG }, { media_type: "image/jpeg", data: JPEG }], root);
    expect(r).toEqual({ ok: true, images: [{ file: "mabc123-x1y2z-0.png", mediaType: "image/png" }, { file: "mabc123-x1y2z-1.jpg", mediaType: "image/jpeg" }] });
    if (!("images" in r)) throw new Error("unreachable");
    expect(existsSync(join(root, "assistant", "images", "mabc123-x1y2z-0.png"))).toBe(true);
    expect(loadAssistantImages({ images: r.images }, root)).toEqual([{ media_type: "image/png", data: PNG }, { media_type: "image/jpeg", data: JPEG }]);
  });

  test("不合格的图整条拒（说清哪张、为什么），一张都不落盘", () => {
    const root = mk();
    const r = saveAssistantImages("mabc123-x1y2z", [{ media_type: "image/png", data: PNG }, { media_type: "image/png", data: JPEG }], root);
    expect(r.ok).toBe(false);
    expect("msg" in r && r.msg).toContain("第 2 张图");
    expect(existsSync(join(root, "assistant", "images"))).toBe(false);
    expect(saveAssistantImages("m-1", "nope", root).ok).toBe(false);
    expect(saveAssistantImages("m-1", undefined, root)).toEqual({ ok: true, images: [] });
  });

  test("读回时文件没了 / 记录被改成别的路径：抛错，不悄悄少转", () => {
    const root = mk();
    expect(() => loadAssistantImages({ images: [{ file: "mabc-x-0.png", mediaType: "image/png" }] }, root)).toThrow("读不出来");
    expect(() => loadAssistantImages({ images: [{ file: "../../config.json", mediaType: "image/png" }] }, root)).toThrow("不合法");
    expect(() => loadAssistantImages({ images: [{ file: "mabc-x-0.png", mediaType: "text/html" }] }, root)).toThrow("不合法");
    expect(loadAssistantImages(undefined, root)).toEqual([]);
  });
});

describe("缩略图与重发只认线程里登记过的", () => {
  const seed = () => {
    const root = mk();
    const saved = saveAssistantImages("mabc123-x1y2z", [{ media_type: "image/png", data: PNG }], root);
    if (!("images" in saved)) throw new Error("unreachable");
    mkdirSync(join(root, "assistant"), { recursive: true });
    writeFileSync(join(root, "assistant", "thread.jsonl"), [
      JSON.stringify({ id: "mabc123-x1y2z", role: "user", text: "看图修一下", ts: "2026-11-05T12:00:00Z", images: saved.images }),
      JSON.stringify({ id: "mabc124-aaaaa", role: "assistant", text: "交给 x 了", ts: "2026-11-05T12:00:01Z", images: saved.images }),
    ].join("\n") + "\n");
    return root;
  };
  test("assistantImageFile：登记过的给路径和类型；越界序号 / 别人的消息 / assistant 那条都不给", () => {
    const root = seed();
    expect(assistantImageFile("mabc123-x1y2z", 0, root)).toEqual({ path: join(root, "assistant", "images", "mabc123-x1y2z-0.png"), mediaType: "image/png" });
    expect(assistantImageFile("mabc123-x1y2z", 1, root)).toBeNull();
    expect(assistantImageFile("mabc123-x1y2z", -1, root)).toBeNull();
    expect(assistantImageFile("mabc124-aaaaa", 0, root)).toBeNull();
    expect(assistantImageFile("nope", 0, root)).toBeNull();
  });
  test("assistantImagesOf：重发时把原来那句的图挂回去", () => {
    const root = seed();
    expect(assistantImagesOf("mabc123-x1y2z", root)).toEqual([{ file: "mabc123-x1y2z-0.png", mediaType: "image/png" }]);
    expect(assistantImagesOf("nope", root)).toEqual([]);
    expect(assistantImagesOf(undefined, root)).toEqual([]);
  });
});

describe("dispatchToRole 收图与附件", () => {
  test("图不合格在派发前就拒，不起任务", async () => {
    const r = await dispatchToRole("owner-whatever", "看图", [{ media_type: "image/png", data: JPEG }]);
    expect(r.ok).toBe(false);
    expect(r.msg).toContain("第 1 张图");
  });
  test("光有图没有话：说清楚要先说一句", async () => {
    const r = await dispatchToRole("owner-whatever", "  ", [{ media_type: "image/png", data: PNG }]);
    expect(r).toEqual({ ok: false, msg: "光有图不知道要办什么：说一句话再发" });
  });
  test("光有附件没有话：说清楚要先说一句；非法 uploadScope 在派发前就拒", async () => {
    const empty = await dispatchToRole("owner-whatever", "  ", undefined, undefined, "draft-11111111-2222-3333-4444-555555555555");
    expect(empty).toEqual({ ok: false, msg: "光有附件不知道要办什么：说一句话再发" });
    const bad = await dispatchToRole("owner-whatever", "按附件改", undefined, undefined, "../escape");
    expect(bad.ok).toBe(false);
    expect(bad.msg).toContain("scope");
  });
});

describe("主助手文件附件落定与读回", () => {
  test("draft scope 落定为 sent scope 后，assistantUploadsOf 与 loadAssistantUploads 返回正确目录和文件列表", () => {
    const root = mk();
    const draft = "draft-11111111-2222-3333-4444-555555555555";
    stageUpload(draft, "report.pdf", Buffer.from("pdf-data"), root);
    const sealed = sealUploadScope(draft, root);
    expect(sealed.scope).toBe("sent-11111111-2222-3333-4444-555555555555");
    mkdirSync(join(root, "assistant"), { recursive: true });
    writeFileSync(join(root, "assistant", "thread.jsonl"), JSON.stringify({
      id: "m-up-1",
      role: "user",
      text: "帮我看这份报告",
      ts: "2026-12-04T12:00:00Z",
      uploadScope: sealed.scope,
      uploads: sealed.files.map(({ name, bytes }) => ({ name, bytes })),
    }) + "\n");
    expect(assistantUploadsOf("m-up-1", root)).toEqual({
      uploadScope: sealed.scope,
      uploads: [{ name: "report.pdf", bytes: 8 }],
    });
    const loaded = loadAssistantUploads({ uploadScope: sealed.scope }, root);
    expect(loaded?.scope).toBe(sealed.scope);
    expect(loaded?.dir).toBe(join(root, "uploads", sealed.scope));
    expect(loaded?.files).toHaveLength(1);
    expect(loaded?.files[0]?.name).toBe("report.pdf");
    expect(loadAssistantUploads(undefined, root)).toBeNull();
  });
});
