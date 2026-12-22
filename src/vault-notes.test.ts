import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  LIBRARY_TABS, applyNotePref, applyNoteTabs, buildLinkIndex, findBacklinks, intMtimeMs, joinRel,
  normalizeLibraryTabOrder, notePrefsView, parseLibraryTabOrder, readNotePrefs, resolveVaultAsset,
  compactVaultList, saveVaultNote, scanVault, searchVault, wikiTarget, writeNotePrefs, RECENT_CAP,
} from "./vault-notes.ts";

let root = "", outside = "";
const put = (rel: string, text: string | Buffer, mtimeSec?: number) => {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  if (mtimeSec) utimesSync(full, mtimeSec, mtimeSec);
  return full;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ownward-vault-notes-"));
  outside = mkdtempSync(join(tmpdir(), "ownward-vault-outside-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("scanVault", () => {
  test("indexes markdown by mtime, skips hidden dirs, indexes images by lowercase basename", () => {
    put("old.md", "# old", 1_000);
    put("work/projects/a/README.md", "# a", 3_000);
    put(".obsidian/workspace.md", "hidden");
    put("Pasted Image 1.PNG", "png");
    put("attachments/Pasted Image 1.png", "png");
    put("notes/x.svg", "<svg/>");
    const { files, assets } = scanVault(root);
    expect(files.map((f) => [f.name, f.dir])).toEqual([["README", "work/projects/a"], ["old", ""]]);
    expect(assets.get("pasted image 1.png")).toEqual([join(root, "Pasted Image 1.PNG"), join(root, "attachments/Pasted Image 1.png")]);
    expect(assets.has("x.svg")).toBe(false);
  });

  test("missing vault root is an empty index, not an error", () => {
    expect(scanVault(join(root, "nope")).files).toEqual([]);
  });
});

describe("compactVaultList（W8-B2：/api/vault/list 的紧凑形状）", () => {
  test("目录只写一次、mtime 取秒；root + dir + name + .md 拼回的正是 scanVault 的绝对路径", () => {
    put("old.md", "# old", 1_000);
    put("work/projects/a/README.md", "# a", 3_000);
    put("work/projects/a/NOTES.md", "# n", 2_000);
    const { files } = scanVault(root);
    const c = compactVaultList(root + "/", files);
    expect(c.root).toBe(root);
    expect(c.dirs).toEqual(["work/projects/a", ""]);
    expect(c.files.map((f) => f.slice(0, 2))).toEqual([[0, "README"], [0, "NOTES"], [1, "old"]]);
    expect(c.files.every((f) => Number.isInteger(f[2]))).toBe(true);
    const rebuilt = c.files.map(([d, name]) => join(c.root, c.dirs[d], `${name}.md`));
    expect(rebuilt).toEqual(files.map((f) => f.path));
  });
});

describe("searchVault", () => {
  test("all terms must hit (name or body); name hits rank first; snippets carry line numbers", () => {
    put("daily/2026-09-20.md", "早上\n和 Alice 讨论了 Ownward 笔记页\n下午写代码", 3_000);
    put("ownward/笔记页设计.md", "搜索 + 最近打开", 2_000);
    put("misc.md", "Ownward only", 1_000);
    const r = searchVault(scanVault(root).files, "ownward 笔记");
    expect(r.hits.map((h) => h.name)).toEqual(["笔记页设计", "2026-09-20"]);
    expect(r.hits[1].matches).toEqual([{ line: 1, text: "和 Alice 讨论了 Ownward 笔记页" }]);
    expect(r.total).toBe(2);
    expect(r.truncated).toBe(false);
  });

  test("cached bodies are revalidated by mtime: edits show up, deleted files drop out", () => {
    const f = put("a.md", "old words", 1_000);
    expect(searchVault(scanVault(root).files, "old").total).toBe(1);
    put("a.md", "new words", 2_000);
    const files = scanVault(root).files;
    expect(searchVault(files, "old").total).toBe(0);
    expect(searchVault(files, "new").total).toBe(1);
    rmSync(f);
    expect(searchVault(scanVault(root).files, "new").total).toBe(0);
  });

  test("limit truncates observably instead of silently", () => {
    for (let i = 0; i < 5; i++) put(`n${i}.md`, "needle");
    const r = searchVault(scanVault(root).files, "needle", 2);
    expect(r.hits.length).toBe(2);
    expect(r.total).toBe(5);
    expect(r.truncated).toBe(true);
  });

  test("blank query returns nothing", () => {
    put("a.md", "x");
    expect(searchVault(scanVault(root).files, "   ").hits).toEqual([]);
  });
});

describe("backlinks", () => {
  test("wikilinks by name, by path suffix and relative md links all count; self links do not", () => {
    const target = put("work/projects/desk/README.md", "# desk\n[[README]] 自己", 5_000);
    put("work/inbox/2026-09-20.md", "- 改了 [[work/projects/desk/README|desk]]\n- 又提到 [[projects/desk/README#现状]]", 4_000);
    put("private/log.md", "见 [说明](../work/projects/desk/README.md)", 3_000);
    put("work/projects/other/README.md", "[[work/projects/desk/README]] 和 [[work/projects/desk/README]]", 2_000);
    put("unrelated.md", "[[work/projects/other/README]]", 1_000);
    const { files } = scanVault(root);
    const hits = findBacklinks(buildLinkIndex(files), files, files.find((f) => f.path === target)!);
    expect(hits.map((h) => h.path)).toEqual([
      join(root, "work/inbox/2026-09-20.md"), join(root, "private/log.md"), join(root, "work/projects/other/README.md"),
    ]);
    expect(hits[0].matches.map((m) => m.line)).toEqual([0, 1]);
    expect(hits[2].matches.length).toBe(1);   // 同一行链两次只记一次
  });

  test("link target normalisation", () => {
    expect(wikiTarget("Work/Projects/Desk/README.md#现状|desk")).toBe("work/projects/desk/readme");
    expect(wikiTarget("#只是页内标题")).toBe("");
    expect(joinRel("a/b", "../c/d%20e.md")).toBe("a/c/d e");
    expect(joinRel("a", "../../x.md")).toBeNull();
  });
});

describe("resolveVaultAsset", () => {
  test("note dir first, then vault root, then by file name anywhere", () => {
    const note = put("work/projects/a/README.md", "");
    put("work/projects/a/img/shot.png", "near");
    put("img/shot.png", "root");
    put("attachments/Pasted image 1.png", "far");
    const { assets } = scanVault(root);
    expect(resolveVaultAsset(root, assets, "img/shot.png", note)?.path).toBe(join(root, "work/projects/a/img/shot.png"));
    expect(resolveVaultAsset(root, assets, "img/shot.png")?.path).toBe(join(root, "img/shot.png"));
    expect(resolveVaultAsset(root, assets, "Pasted%20image%201.png|300", note)).toEqual({ path: join(root, "attachments/Pasted image 1.png"), type: "image/png" });
  });

  test("refuses traversal, non-images, svg, hidden dirs and symlinks that leave the vault", () => {
    const note = put("n.md", "");
    writeFileSync(join(outside, "secret.png"), "x");
    put("x.svg", "<svg onload=alert(1)>");
    put(".trash/old.png", "x");
    put("n2.md", "not an image");
    symlinkSync(join(outside, "secret.png"), join(root, "link.png"));
    const { assets } = scanVault(root);
    expect(resolveVaultAsset(root, assets, `../${outside.split("/").pop()}/secret.png`, note)).toBeNull();
    expect(resolveVaultAsset(root, assets, "x.svg", note)).toBeNull();
    expect(resolveVaultAsset(root, assets, ".trash/old.png", note)).toBeNull();
    expect(resolveVaultAsset(root, assets, "n2.md", note)).toBeNull();
    expect(resolveVaultAsset(root, assets, "link.png", note)).toBeNull();
    expect(resolveVaultAsset(root, assets, "a\0.png", note)).toBeNull();
  });
});

describe("saveVaultNote", () => {
  test("writes when the base version still matches and reports the new integer mtime", () => {
    const f = put("a.md", "v1", 1_000);
    const base = intMtimeMs(statSync(f).mtimeMs);
    const r = saveVaultNote(f, "v2", base);
    expect(r.ok).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("v2");
    expect(r.ok && Number.isInteger(r.mtime)).toBe(true);
    expect(r.ok && r.mtime).toBe(intMtimeMs(statSync(f).mtimeMs));
  });

  test("normalises fractional stat.mtimeMs to integer ms across scan, search, backlinks, save and HTTP routes", async () => {
    expect(intMtimeMs(1796375571557.461)).toBe(1796375571557);
    expect(intMtimeMs(1796375571557)).toBe(1796375571557);
    const goals = put("memory/goals.md", "# goals\n完成研发工作\n");
    const ref = put("daily/ref.md", "关联 [[memory/goals]]\n");
    // 写入带亚毫秒小数的时间戳（贴近真实 APFS 场景 1796375571557.461ms）
    utimesSync(goals, 1796375571.461, 1796375571.461);
    utimesSync(ref, 1796375572.789, 1796375572.789);
    const { files } = scanVault(root);
    expect(files.every((f) => Number.isInteger(f.mtime))).toBe(true);
    const searchRes = searchVault(files, "完成研发工作");
    expect(searchRes.hits.length).toBe(1);
    expect(Number.isInteger(searchRes.hits[0].mtime)).toBe(true);
    const backlinks = findBacklinks(buildLinkIndex(files), files, files.find((f) => f.path === goals)!);
    expect(backlinks.length).toBe(1);
    expect(Number.isInteger(backlinks[0].mtime)).toBe(true);

    // 兼容旧版客户端带回的浮点 baseMtime（同毫秒小数不误判冲突），保存后返回整数 mtime
    const exactInt = intMtimeMs(statSync(goals).mtimeMs);
    const savedWithFloatBase = saveVaultNote(goals, "# goals\nupdated-float\n", exactInt + 0.461);
    expect(savedWithFloatBase.ok).toBe(true);
    expect(savedWithFloatBase.ok && Number.isInteger(savedWithFloatBase.mtime)).toBe(true);

    // 验证 /api/vault/file、/api/vault/search、/api/vault/backlinks、/api/vault/save 原始 JSON 均不含浮点 mtime
    const dataDir = join(outside, "data"), cfgDir = join(outside, "cfg");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ vault: { root } }));
    utimesSync(goals, 1796375571.461, 1796375571.461);
    const script = `
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
      const call = async (path, init) => {
        const u = new URL("http://localhost" + path);
        const r = await handleWorkbench(new Request(u, init), u);
        return { status: r.status, raw: await r.text() };
      };
      const file = await call("/api/vault/file?path=" + encodeURIComponent(${JSON.stringify(goals)}));
      const fileJson = JSON.parse(file.raw);
      const search = await call("/api/vault/search?q=" + encodeURIComponent("updated-float"));
      const backlinks = await call("/api/vault/backlinks?path=" + encodeURIComponent(${JSON.stringify(goals)}));
      const saveNew = await call("/api/vault/save", { method: "POST", body: JSON.stringify({ path: ${JSON.stringify(goals)}, content: "# goals\\nsaved-new\\n", baseMtime: fileJson.mtime }) });
      const saveNewJson = JSON.parse(saveNew.raw);
      const saveLegacy = await call("/api/vault/save", { method: "POST", body: JSON.stringify({ path: ${JSON.stringify(goals)}, text: "# goals\\nsaved-legacy\\n", mtime: saveNewJson.mtime }) });
      console.log(JSON.stringify({ file, search, backlinks, saveNew, saveLegacy }));
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      env: { ...process.env, OWNWARD_DATA_ROOT: dataDir, OWNWARD_CONFIG_ROOT: cfgDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const res = JSON.parse(out.trim().split("\n").at(-1)!);
    for (const part of [res.file, res.search, res.backlinks, res.saveNew]) {
      expect(part.status).toBe(200);
      expect(part.raw).not.toMatch(/"mtime"\s*:\s*\d+\.\d+/);
    }
    expect(res.saveLegacy.status).toBe(400);
    expect(Number.isInteger(JSON.parse(res.file.raw).mtime)).toBe(true);
    expect(Number.isInteger(JSON.parse(res.saveNew.raw).mtime)).toBe(true);
    expect(readFileSync(goals, "utf8")).toBe("# goals\nsaved-new\n");
  });

  test("refuses to overwrite a file changed elsewhere, and reports a deleted one", () => {
    const f = put("a.md", "v1", 1_000);
    const base = intMtimeMs(statSync(f).mtimeMs);
    put("a.md", "harvest appended", 2_000);
    const r = saveVaultNote(f, "mine", base);
    expect(r).toEqual({ ok: false, code: "VAULT_CONFLICT", mtime: intMtimeMs(statSync(f).mtimeMs) });
    expect(readFileSync(f, "utf8")).toBe("harvest appended");
    expect(saveVaultNote(join(root, "gone.md"), "x", 1)).toEqual({ ok: false, code: "VAULT_GONE" });
  });

  test("without a base version the user's explicit overwrite goes through (and recreates folders)", () => {
    const f = join(root, "new/dir/a.md");
    expect(saveVaultNote(f, "mine").ok).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("mine");
  });

  test("refuses to overwrite managed projects/<slug>/status.md via saveVaultNote and HTTP /api/vault/save (403 VAULT_READONLY)", async () => {
    const { formatProjectStatusDoc } = await import("./project-status-doc.ts");
    const doc = formatProjectStatusDoc(
      { project: "demo", scope: "private", asOf: "2026-12-15", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:1" },
      "# demo · 当前现状\n- a",
    );
    const stFile = put("private/projects/demo/status.md", doc.markdown);
    const res = saveVaultNote(stFile, "overwrite attempt");
    expect(res.ok).toBe(false);
    expect("code" in res ? res.code : "").toBe("VAULT_READONLY");
    expect(readFileSync(stFile, "utf8")).toBe(doc.markdown);

    const dataDir = join(outside, "ro-data"), cfgDir = join(outside, "ro-cfg");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ vault: { root } }));
    const script = `
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
      const call = async (path, init) => {
        const u = new URL("http://localhost" + path);
        const r = await handleWorkbench(new Request(u, init), u);
        return { status: r.status, body: await r.json() };
      };
      const file = await call("/api/vault/file?path=" + encodeURIComponent(${JSON.stringify(stFile)}));
      const save = await call("/api/vault/save", { method: "POST", body: JSON.stringify({ path: ${JSON.stringify(stFile)}, content: "hack" }) });
      console.log(JSON.stringify({ file, save }));
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      env: { ...process.env, OWNWARD_DATA_ROOT: dataDir, OWNWARD_CONFIG_ROOT: cfgDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const parsed = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(parsed.file.status).toBe(200);
    expect(parsed.file.body.readonly).toBe(true);
    expect(parsed.file.body.readmePath).toContain("README.md");
    expect(parsed.save.status).toBe(403);
    expect(parsed.save.body.code).toBe("VAULT_READONLY");

    // P0-06：指向托管 status.md 的软链别名同样必须被拦截，绝不能跟随软链覆写
    const aliasLink = join(root, "notes", "alias-status.md");
    mkdirSync(join(root, "notes"), { recursive: true });
    symlinkSync(stFile, aliasLink);
    const linkSave = saveVaultNote(aliasLink, "hack via symlink", undefined, root);
    expect(linkSave.ok).toBe(false);
    expect(readFileSync(stFile, "utf8")).toBe(doc.markdown);

    // P0-06 ①：硬链接（共享 inode）指向托管 status.md 同样必须被拒绝写入，原文件纹丝不动
    const hardLink = join(root, "notes", "hardlink-status.md");
    linkSync(stFile, hardLink);
    const hardSave = saveVaultNote(hardLink, "hack via hardlink", undefined, root);
    expect(hardSave.ok).toBe(false);
    expect(readFileSync(stFile, "utf8")).toBe(doc.markdown);
  });
});

describe("note prefs", () => {
  test("open moves to the front, dedupes and caps; pin/unpin toggles", () => {
    let p = { recent: [], pinned: [] } as ReturnType<typeof readNotePrefs>;
    for (let i = 0; i < RECENT_CAP + 5; i++) p = applyNotePref(p, "open", `n${i}`, new Date(i * 1000));
    p = applyNotePref(p, "open", "n10", new Date(99_000));
    expect(p.recent.length).toBe(RECENT_CAP);
    expect(p.recent[0]).toEqual({ rel: "n10", at: new Date(99_000).toISOString() });
    expect(p.recent.filter((r) => r.rel === "n10").length).toBe(1);
    p = applyNotePref(applyNotePref(applyNotePref(p, "pin", "a"), "pin", "b"), "pin", "a");
    expect(p.pinned).toEqual(["a", "b"]);
    expect(applyNotePref(p, "unpin", "a").pinned).toEqual(["b"]);
  });

  test("round-trips through disk, tolerates corruption, hides notes that no longer exist, and preserves custom tab order", () => {
    const file = join(root, "data/notes-prefs.json");
    expect(readNotePrefs(file)).toEqual({ recent: [], pinned: [], tabs: ["notes", "shares", "files"] });
    writeNotePrefs(file, applyNoteTabs({ recent: [{ rel: "a", at: "2026-09-21T00:00:00.000Z" }, { rel: "gone", at: "x" }], pinned: ["a"] }, ["files", "shares", "notes"]));
    const back = readNotePrefs(file);
    expect(back.recent.length).toBe(2);
    expect(back.tabs).toEqual(["files", "shares", "notes"]);
    put("a.md", "");
    expect(notePrefsView(root, back)).toEqual({
      ok: true,
      recent: [{ path: join(root, "a.md"), at: "2026-09-21T00:00:00.000Z" }],
      pinned: [join(root, "a.md")],
      tabs: ["files", "shares", "notes"],
    });
    writeFileSync(file, JSON.stringify({ recent: [], pinned: ["a"], tabs: ["shares", "bogus", "shares"] }));
    expect(readNotePrefs(file).tabs).toEqual(["shares", "notes", "files"]);
    expect(normalizeLibraryTabOrder(["files"])).toEqual(["files", "notes", "shares"]);
    expect(parseLibraryTabOrder(["shares", "files", "notes"])).toEqual(["shares", "files", "notes"]);
    expect(parseLibraryTabOrder(["shares", "files"])).toBeNull();
    expect(parseLibraryTabOrder(["shares", "shares", "notes"])).toBeNull();
    expect(parseLibraryTabOrder(["shares", "files", "unknown"])).toBeNull();
    writeFileSync(file, "{");
    expect(readNotePrefs(file)).toEqual({ recent: [], pinned: [], tabs: [...LIBRARY_TABS] });
  });
});
