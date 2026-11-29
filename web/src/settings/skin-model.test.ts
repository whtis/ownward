// 皮肤缓存：设置页写的 ownward-skin-boot，boot.js（../skin.ts applySkinBoot）必须读得回来——刷新时不闪原生色
import { beforeEach, expect, test } from "bun:test";
import { applySkin, BUILTIN_SKINS, paletteFromPixels, skinBootRecord, tuneAccent, wpImage, type Skin } from "./skin-model.ts";
import { applySkinBoot } from "../skin.ts";

class MemStore { m = new Map<string, string>(); getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; } setItem(k: string, v: string) { this.m.set(k, String(v)); } removeItem(k: string) { this.m.delete(k); } }
function fakeDoc() {
  const props = new Map<string, string>(), meta: Record<string, string> = {};
  const doc = {
    documentElement: { dataset: {} as Record<string, string | undefined>, style: { setProperty: (k: string, v: string) => { props.set(k, v); }, removeProperty: (k: string) => props.delete(k) } },
    getElementById: (id: string) => (id === "meta-theme" ? { setAttribute: (k: string, v: string) => { meta[k] = v; } } : null),
  };
  return { doc, props, meta };
}
let store: MemStore;
beforeEach(() => { store = new MemStore(); (globalThis as any).localStorage = store; });

const byId = (id: string) => BUILTIN_SKINS.find((s) => s.id === id)!;

test("记录格式 = 旧 skin.js 那七个字段", () => {
  expect(Object.keys(skinBootRecord(byId("aurora"), "vivid"))).toEqual(["mode", "accent", "accent2", "wp", "intensity", "themeColor", "look"]);
  expect(skinBootRecord(byId("native-light"), "bogus")).toEqual({ mode: "light", accent: "#176fc1", accent2: "#0d8ebf", wp: "", intensity: "normal", themeColor: "#f5f3ee", look: "" });
});

for (const [id, intensity] of [["aurora", "vivid"], ["native-light", "normal"], ["ink-dark", "subtle"], ["win98", "subtle"]] as const) {
  test(`写进去 boot 读得回来：${id} / ${intensity}`, () => {
    const a = fakeDoc();
    applySkin(byId(id), intensity, a.doc as any, store);
    const b = fakeDoc();
    applySkinBoot(b.doc as any);
    const s = byId(id), wp = wpImage(s);
    expect(b.doc.documentElement.dataset.theme).toBe(s.mode === "light" ? "light" : undefined);
    expect(b.props.get("--accent")).toBe(s.accent);
    expect(b.props.get("--accent-2")).toBe(s.accent2);
    expect(b.props.get("--wp-image")).toBe(wp || undefined);
    expect(b.doc.documentElement.dataset.wpIntensity).toBe(wp ? intensity : undefined);
    expect(b.doc.documentElement.dataset.look).toBe(s.look);
    expect(b.meta.content).toBe(a.meta.content);
    // 两边对 <html> 做的事一致（除了 data-theme 暗轨：applySkin 写空串，boot 直接删——CSS 只认 ="light"，效果相同）
    expect(b.props.get("--wp-image")).toBe(a.props.get("--wp-image"));
    expect(store.getItem("ownward-skin")).toBe(id);
    expect(store.getItem("ownward-theme")).toBe(s.mode === "light" ? "light" : "");
  });
}

test("自定义皮肤的资产壁纸也读得回来；非法资产名不进 CSS", () => {
  const custom: Skin = { id: "c1", name: "海", mode: "dark", accent: "#3388cc", accent2: "#cc8833", asset: "0123456789abcdef0123.webp", custom: true };
  applySkin(custom, "normal", fakeDoc().doc as any, store);
  const b = fakeDoc(); applySkinBoot(b.doc as any);
  expect(b.props.get("--wp-image")).toBe('url("/skin-asset/0123456789abcdef0123.webp")');
  expect(wpImage({ asset: "../../etc/passwd" })).toBeNull();
});

test("取色：一张以蓝为主、带一点橙的图 → accent 偏蓝、accent2 偏橙；tuneAccent 收口极端明度", () => {
  const px: number[] = [];
  for (let i = 0; i < 300; i++) px.push(40, 110, 200, 255);
  for (let i = 0; i < 60; i++) px.push(230, 140, 40, 255);
  const p = paletteFromPixels(px);
  expect(p.accent).toMatch(/^#2[0-9a-f]6[0-9a-f]c[0-9a-f]$/);
  expect(p.accent2).toMatch(/^#e[0-9a-f]8[0-9a-f]2[0-9a-f]$/);
  expect(p.suggestMode).toBe("dark");
  expect(tuneAccent("#050505", "dark")).not.toBe("#050505");
  expect(tuneAccent("#3388cc", "dark")).toBe("#3388cc");
  expect(tuneAccent(null, "light")).toBe("#176fc1");
});
