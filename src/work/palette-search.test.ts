import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("全局搜索与旧接口隔离，按消息返回，长任务只取附近窗口，旧话题按 ID 补齐", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-search-")), data = join(root, "data");
  try {
    mkdirSync(join(data, "tasks"), { recursive: true });
    mkdirSync(join(data, "assistant"));
    const ts = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
    const messages = [
      { id: "old", role: "user", text: "准备资料", ts: ts(0) },
      { id: "reply", role: "assistant", text: "长文".repeat(2800) + "简历末尾", replyTo: "old", ts: ts(1) },
      { id: "follow", role: "user", text: "补充简历", threadId: "old", ts: ts(40) },
      ...Array.from({ length: 205 }, (_, i) => ({ id: "u" + i, role: "user", text: "其他话题", ts: ts(50 + i) })),
    ];
    writeFileSync(join(data, "assistant/thread.jsonl"), messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    writeFileSync(join(data, "assistant/archived.json"), JSON.stringify({ old: ts(41) }));
    const tasks = ["draft", "org"].map((id) => ({ id, project: "材料", roleName: "简历编辑", cwd: root,
      title: "资料汇总", task: "资料汇总", engine: true, mode: "claude-bg", startedAt: ts(0), status: "exited",
      ...(id === "org" ? { kind: "org-main" } : {}) }));
    writeFileSync(join(data, "tasks.json"), JSON.stringify([...tasks, { ...tasks[0], id: "handoff", roleName: "写作" }]));
    for (const { id } of tasks) writeFileSync(join(data, "tasks", id + ".session.json"), JSON.stringify({
      messages: Array.from({ length: 1200 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user", ts: ts(i), text: i === 4 || i === 39 ? `简历${i}` : "进度",
      })),
    }));
    const script = `
      import { SessionRepository } from ${JSON.stringify(join(import.meta.dir, "../sessions/repository.ts"))};
      const repo = new SessionRepository(process.env.OWNWARD_DATA_ROOT);
      repo.bind({taskId:"draft", providerId:"claude", nativeRef:"fixture", cwd:${JSON.stringify(root)}, source:"legacy"});
      const { writeInitialHistory } = await import(${JSON.stringify(join(import.meta.dir, "../kernel/sessions/initial-history.ts"))});
      const taskId = "handoff";
      const first = repo.reserve({ taskId, providerId:"claude", cwd:${JSON.stringify(root)} });
      const second = repo.handoff({ taskId, expectedSessionId:first.id, providerId:"codex" }).current;
      const third = repo.handoff({ taskId, expectedSessionId:second.id, providerId:"codebuddy" }).current;
      [first, second, third].forEach((s, i) => writeInitialHistory(process.env.OWNWARD_DATA_ROOT, {
        sessionId:s.id, providerId:s.providerId, nativeRef:"fixture"+i,
        messages:[{ role:"user", text:"接棒材料"+i, ts:new Date(1796083200000+i*1000).toISOString() }]
      }));
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "../workbench.ts"))});
      async function get(path) {
        const u = new URL("http://localhost/api/" + path);
        const r = await handleWorkbench(new Request(u), u);
        return r.ok ? r.json() : r.status;
      }
      const search = "search?palette=1&q=简历";
      const all = await get(search);
      const chain = await get("search?palette=1&source=task&q=接棒材料");
      const link = "&around=0&indexKey=" + encodeURIComponent("runner:"+second.id);
      console.log("__RESULT__" + JSON.stringify({
        chain, middle:await get("dev/messages?id=handoff"+link), unrelated:await get("dev/messages?id=draft"+link),
        all, task:await get(search+"&source=task&limit=1"), main:await get(search+"&source=assistant"),
        old:await get("search?q=简历"), page:await get("dev/messages?id=draft&around=39&indexKey=legacy:draft"),
        missing:await get("dev/messages?id=draft&around=38&indexKey=legacy:other"),
        invalid:await get("dev/messages?id=draft&around=-1"), tail:await get("dev/messages?id=draft&tail=2")
      }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: root }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const r = JSON.parse(out.split("__RESULT__").at(-1)!);
    expect(r.all.hits.map((h: any) => h.messageId ?? h.ord ?? h.field)).toEqual(["follow", 39, 4, "reply", "role"]);
    expect(r.main.hits[1]).toMatchObject({ taskId: "as:old", messageId: "reply", archived: true, field: "message" });
    expect(r.main.hits[1].snippet).toContain("简历末尾");
    expect(r.task.hits.map((h: any) => h.field)).toEqual(["message", "role"]);
    expect(r.task.hits[0]).toMatchObject({ taskId: "draft", indexKey: "legacy:draft", ord: 39, at: Date.parse(ts(39)) });
    expect(r.old.hits.some((h: any) => h.field || h.taskId === "as:old")).toBe(false);
    expect(r.page.messages.length).toBe(49);
    expect(r.page.messages[r.page.matchedOrd - r.page.omitted].text).toBe("简历39");
    expect(r.missing).toBe(404);
    expect(r.invalid).toBe(400);
    expect(r.tail.omitted).toBe(1198);
    expect(r.chain.hits.map((h: any) => [h.taskId, h.snippet])).toEqual([
      ["handoff", "接棒材料2"], ["handoff", "接棒材料1"], ["handoff", "接棒材料0"],
    ]);
    expect(r.middle.matchedOrd).toBe(2);
    expect(r.middle.messages[2].text).toBe("接棒材料1");
    expect(r.unrelated).toBe(404);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
