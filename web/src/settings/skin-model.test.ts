// V4 皮肤缓存与系统跟随契约测试：设置页写的 ownward-skin-boot，boot.js（../skin.ts applySkinBoot）必须读得回来且自动迁移 V1 遗留缓存
import { beforeEach, expect, test } from "bun:test";
import { applySkin, BUILTIN_SKINS, pairedSkins, paletteFromPixels, skinBootRecord, tuneAccent, wpImage, type Skin } from "./skin-model.ts";
import { applySkinBoot } from "../skin.ts";

class MemStore {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

function fakeDoc() {
  const props = new Map<string, string>(), meta: Record<string, string> = {};
  const doc = {
    documentElement: {
      dataset: {} as Record<string, string | undefined>,
      style: { setProperty: (k: string, v: string) => { props.set(k, v); }, removeProperty: (k: string) => props.delete(k) },
    },
    getElementById: (id: string) => (id === "meta-theme" ? { setAttribute: (k: string, v: string) => { meta[k] = v; } } : null),
  };
  return { doc, props, meta };
}

let store: MemStore;
let sysLight = true;
beforeEach(() => {
  store = new MemStore();
  sysLight = true;
  (globalThis as any).localStorage = store;
  (globalThis as any).matchMedia = (q: string) => ({
    matches: q.includes("light") ? sysLight : !sysLight,
    addEventListener: () => {},
  });
});

const byId = (id: string) => BUILTIN_SKINS.find((s) => s.id === id)!;

test("内置实色色板覆盖 6 套（3 组昼夜配对），记录格式与 boot 严格一致", () => {
  expect(BUILTIN_SKINS.map((s) => s.id)).toEqual([
    "native-light", "slate-light", "sage-light",
    "native-dark", "midnight-dark", "obsidian-dark",
  ]);
  expect(skinBootRecord(byId("native-light"), "bogus")).toEqual({
    mode: "light", accent: "#176fc1", accent2: "#0d8ebf", wp: "", intensity: "normal", themeColor: "#f5f3ee", palette: "",
  });
  expect(pairedSkins(byId("slate-light")).dark.id).toBe("midnight-dark");
  expect(pairedSkins(byId("obsidian-dark")).light.id).toBe("sage-light");
});

for (const id of ["native-light", "slate-light", "sage-light", "native-dark", "midnight-dark", "obsidian-dark"] as const) {
  test(`写进去 boot 读得回来：${id}`, () => {
    const a = fakeDoc();
    const s = byId(id);
    applySkin(s, "normal", a.doc as any, store, s.mode);
    const b = fakeDoc();
    applySkinBoot(b.doc as any);
    expect(b.doc.documentElement.dataset.theme).toBe(s.mode === "light" ? "light" : undefined);
    expect(b.doc.documentElement.dataset.palette).toBe(s.palette || undefined);
    expect(b.props.get("--accent")).toBe(s.accent);
    expect(b.props.get("--accent-2")).toBe(s.accent2);
    expect(b.meta.content).toBe(a.meta.content);
    expect(store.getItem("ownward-skin")).toBe(id);
  });
}

test("跟随系统（auto）：按系统昼夜自动切换配对的冷砚 / 深海色板", () => {
  sysLight = true;
  applySkin(byId("slate-light"), "normal", fakeDoc().doc as any, store, "auto");
  const day = fakeDoc();
  applySkinBoot(day.doc as any);
  expect(day.doc.documentElement.dataset.theme).toBe("light");
  expect(day.doc.documentElement.dataset.palette).toBe("slate");
  expect(day.props.get("--accent")).toBe("#2563eb");

  sysLight = false;
  const night = fakeDoc();
  applySkinBoot(night.doc as any);
  expect(night.doc.documentElement.dataset.theme).toBeUndefined();
  expect(night.doc.documentElement.dataset.palette).toBe("midnight");
  expect(night.props.get("--accent")).toBe("#58a6ff");
});

test("旧 V1 渐变皮肤（如 daybreak / aurora / win98）在首屏自动迁移到干净实色色板并清掉壁纸", () => {
  store.setItem("ownward-skin", "daybreak");
  store.setItem("ownward-skin-boot", JSON.stringify({
    mode: "light", accent: "#c2622e", accent2: "#2e7dc2",
    wp: "linear-gradient(135deg, #dfe9f5 0%, #f7c9a8 100%)", intensity: "normal", themeColor: "#f5f3ee", look: "win98",
  }));
  const b = fakeDoc();
  applySkinBoot(b.doc as any);
  expect(store.getItem("ownward-skin")).toBe("slate-light");
  expect(b.doc.documentElement.dataset.palette).toBe("slate");
  expect(b.doc.documentElement.dataset.wp).toBeUndefined();
  expect(b.doc.documentElement.dataset.look).toBeUndefined();
  expect(b.props.get("--accent")).toBe("#2563eb");
});

test("自定义皮肤的资产壁纸保留可读；非法资产名不进 CSS", () => {
  const custom: Skin = { id: "c1", name: "海", mode: "dark", accent: "#3388cc", accent2: "#47c7f4", asset: "0123456789abcdef0123.webp", custom: true };
  applySkin(custom, "subtle", fakeDoc().doc as any, store);
  const b = fakeDoc(); applySkinBoot(b.doc as any);
  expect(b.props.get("--wp-image")).toBe('url("/skin-asset/0123456789abcdef0123.webp")');
  expect(b.doc.documentElement.dataset.wpIntensity).toBe("subtle");
  expect(wpImage({ asset: "../../etc/passwd" })).toBeNull();
});

test("取色与 tuneAccent：避开 --attention 琥珀橙色域（18°–52°），防止与审批告警撞色", () => {
  const px: number[] = [];
  for (let i = 0; i < 300; i++) px.push(40, 110, 200, 255);
  for (let i = 0; i < 60; i++) px.push(230, 140, 40, 255);
  const p = paletteFromPixels(px);
  expect(p.accent).toMatch(/^#2[0-9a-f]6[0-9a-f]c[0-9a-f]$/);
  expect(p.suggestMode).toBe("dark");
  expect(tuneAccent("#c2622e", "light")).toBe("#176fc1");
  expect(tuneAccent("#d97a2b", "light")).toBe("#176fc1");
  expect(tuneAccent("#f09c5c", "dark")).toBe("#58a6ff");
  expect(tuneAccent("#050505", "dark")).not.toBe("#050505");
  expect(tuneAccent("#3388cc", "dark")).toBe("#3388cc");
  expect(tuneAccent(null, "light")).toBe("#176fc1");
});
