import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NoticeService, noticeService, recordNotice } from "./notices.ts";
import { RunnerJournalBusyError } from "../../runner/durable-journal.ts";
import { takeTurnNotices } from "../sessions/turn-notices.ts";

const roots: string[] = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "ownward-notice-index-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const note = { taskId: "task", sessionId: "session", kind: "note" as const, text: "更新" };
const target = { sessionId: "session", taskIds: ["task"] };

test("多实例追加、删除、换文件、截断和等长原地覆盖与重新折叠一致", () => {
  const root = tempRoot(), a = new NoticeService(root), b = new NoticeService(root);
  const same = () => expect(a.list()).toEqual(new NoticeService(root).list());
  a.record({ ...note, id: "a" });
  same();
  b.record({ ...note, id: "b" });
  same();
  b.takeFor(target, { commandId: "first" });
  same();
  expect(a.get("a")?.consumedBy?.commandId).toBe("first");
  b.release(["a"], { commandId: "first" });
  expect(a.list({ consumed: false }).map(n => n.id)).toEqual(["a"]);
  const row = readFileSync(a.file, "utf8").split("\n")[0] + "\n";
  truncateSync(a.file, Buffer.byteLength(row));
  same();
  writeFileSync(a.file, row.replace("更新", "改写"));
  same();
  writeFileSync(a.file + ".tmp", row.replace("更新", "替换"));
  renameSync(a.file + ".tmp", a.file);
  same();
  writeFileSync(a.file, row + row.replace('"a"', '"c"'));
  same();
  unlinkSync(a.file);
  expect(a.get("a")).toBeNull();
  b.record({ ...note, id: "d" });
  same();
});

test("同 inode 截断后增长，即使旧首尾未变，也不能误退中间已转交给其他消费者的决定", () => {
  const root = tempRoot(), service = new NoticeService(root);
  for (let i = 0; i < 20; i++) service.record({ ...note, id: "note-" + i });
  service.takeFor(target, { commandId: "a" });
  expect(service.get("note-7")?.consumedBy).toEqual({ commandId: "a" });
  const lines = readFileSync(service.file, "utf8").trimEnd().split("\n").map(raw => JSON.parse(raw));
  lines.find(row => row.op === "consume" && row.id === "note-7").by.commandId = "b";
  lines.push({ op: "release", id: "note-1", at: new Date().toISOString() });
  writeFileSync(service.file, lines.map(row => JSON.stringify(row)).join("\n") + "\n");
  expect(service.release(["note-7"], { commandId: "a" })).toBe(0);
  expect(service.get("note-7")?.consumedBy).toEqual({ commandId: "b" });
  expect(service.list()).toEqual(new NoticeService(root).list());
});

test("坏尾不吞下一条，分段追加的 UTF-8、未换行的合法旧记录仍然能读", () => {
  const root = tempRoot(), svc = new NoticeService(root);
  const a = svc.record({ ...note, id: "a" });
  const row = Buffer.from(JSON.stringify({ op: "create", notice: { ...a, id: "b" } }));
  const cut = row.indexOf("更") + 1;
  appendFileSync(svc.file, row.subarray(0, cut));
  expect(svc.list()).toEqual([a]);
  expect(svc.bad).toBe(1);
  appendFileSync(svc.file, row.subarray(cut));
  expect(svc.get("b")?.text).toBe("更新");
  expect(svc.bad).toBe(0);
  svc.record({ ...note, id: "c" });
  appendFileSync(svc.file, '{"op":"consume"');
  svc.record({ ...note, id: "d" });
  expect(svc.list().map(n => n.id)).toEqual(["a", "b", "c", "d"]);
  expect(svc.bad).toBe(1);
  expect(svc.list()).toEqual(new NoticeService(root).list());
  expect(svc.bad).toBe(1);
  truncateSync(svc.file);
  expect(svc.list()).toEqual([]);
  expect(svc.bad).toBe(0);
});

test("同一轮重试只带原批次，目标按任务或会话匹配、同时间按首次创建顺序去重", () => {
  const root = tempRoot(), svc = new NoticeService(root, () => 1234);
  svc.record({ ...note, id: "a", sessionId: "other" });
  svc.record({ ...note, id: "b", taskId: "other" });
  svc.record({ ...note, id: "c" });
  svc.record({ ...note, id: "other", sessionId: "other", taskId: "other" });
  const by = { commandId: "cmd", runId: "run" };
  const first = svc.takeForSession("session", by, ["task", "task"]);
  expect(first.map(n => n.id)).toEqual(["a", "b", "c"]);
  svc.record({ ...note, id: "later" });
  expect(new NoticeService(root).takeFor(target, by)).toEqual(first);
  expect(takeTurnNotices(root, target, "重试", by, 20 * 60_000)?.notices).toEqual(first);
  expect(svc.takeFor(target, { commandId: "next" }).map(n => n.id)).toEqual(["later"]);
  expect(svc.release(["later", "later"], { commandId: "next" })).toBe(1);
  expect(svc.get("other")?.consumedAt).toBeUndefined();
});

test("返回值、调用方的消费者对象和回调参数均不污染索引或 release 的所有者", () => {
  const svc = new NoticeService(tempRoot()), by = { commandId: "a" };
  svc.record({ ...note, id: "n" }).text = "改写";
  svc.get("n")!.text = "改写";
  svc.list()[0].id = "改写";
  const turn = takeTurnNotices(svc.dataRoot, target, "继续", by)!;
  by.commandId = "wrong";
  turn.notices[0].id = "wrong";
  turn.notices[0].consumedBy!.commandId = "wrong";
  svc.reclaim(target, n => { n.text = "改写"; n.consumedBy!.commandId = "wrong"; return false; });
  expect(svc.get("n")).toMatchObject({ text: "更新", consumedBy: { commandId: "a" } });
  turn.release();
  expect(svc.get("n")?.consumedAt).toBeUndefined();
  svc.takeFor(target, { commandId: "b" });
  turn.release();
  expect(svc.get("n")?.consumedBy?.commandId).toBe("b");
});

test("损坏的 run 日志不影响新决定，也不会把未证实丢失的决定转给其他轮次", () => {
  const root = tempRoot(), svc = new NoticeService(root);
  svc.record({ ...note, id: "old" });
  svc.takeFor(target, { commandId: "prior" });
  svc.record({ ...note, id: "new" });
  writeFileSync(join(root, "runs.jsonl"), "{");
  const next = takeTurnNotices(root, target, "新的一轮", { commandId: "next" }, Date.now() + 20 * 60_000);
  expect(next?.notices.map(n => n.id)).toEqual(["new"]);
  expect(svc.get("old")?.consumedBy?.commandId).toBe("prior");
});

test("查 run 期间允许其他人写入，锁内重验归属、领取新决定，不套用旧的回收判断", () => {
  const root = tempRoot(), svc = new NoticeService(root), other = new NoticeService(root);
  svc.record({ ...note, id: "old" });
  svc.takeFor(target, { commandId: "owner-1" });
  let calls = 0;
  const got = svc.takeFor(target, { commandId: "next" }, claimed => {
    calls++;
    expect(existsSync(svc.file + ".write.lock")).toBeFalse();
    expect(claimed.map(n => n.id)).toEqual(["old"]);
    other.record({ ...note, taskId: "unrelated", sessionId: "another", kind: "deny-reason", id: "unrelated" });
    expect(other.release(["old"], { commandId: "owner-1" })).toBe(1);
    other.takeFor(target, { commandId: "owner-2" });
    other.record({ ...note, id: "late" });
    return new Set(["old"]);
  });
  expect(calls).toBe(1);
  expect(got.map(n => n.id)).toEqual(["late"]);
  expect(svc.get("old")?.consumedBy).toEqual({ commandId: "owner-2" });
  expect(new NoticeService(root).get("unrelated")?.kind).toBe("deny-reason");
});

test("单独回收期间，即使同一毫秒重新绑定相同命令也不能沿用旧判断", () => {
  const root = tempRoot(), svc = new NoticeService(root, () => 2000), other = new NoticeService(root, () => 2000);
  const by = { commandId: "same" };
  svc.record({ ...note, id: "prior" });
  svc.takeFor(target, by);
  const reclaimed = svc.reclaim(target, n => {
    expect(existsSync(svc.file + ".write.lock")).toBeFalse();
    other.release([n.id], by);
    other.takeFor(target, by);
    return true;
  });
  expect(reclaimed).toBe(0);
  expect(svc.get("prior")?.consumedBy).toEqual(by);
});

test("跨进程竞争写入与领取只产生一份记录，一次回收也只转移给一个消费者", async () => {
  const root = tempRoot(), svc = new NoticeService(root);
  async function compete(op: string) {
    const jobs = Array.from({ length: 4 }, (_, i) => {
      const script = `
        import { NoticeService } from ${JSON.stringify(join(import.meta.dir, "notices.ts"))};
        import { takeTurnNotices } from ${JSON.stringify(join(import.meta.dir, "../sessions/turn-notices.ts"))};
        import { writeSync } from "fs";
        const root = process.env.OWNWARD_DATA_ROOT, target = { taskIds: ["task"] };
        const svc = new NoticeService(root, () => { Bun.sleepSync(5); return Date.now() - 20 * 60_000; });
        const by = { commandId: "${op}-${i}" };
        writeSync(1, "ready");
        await Bun.stdin.text();
        for (let retry = 0; ; retry++) {
          try {
            const result = ${op === "record"
              ? 'svc.record({ id: "one", taskId: "task", sessionId: "session", kind: "note", text: by.commandId }).text'
              : op === "take" ? 'svc.takeFor(target, by).length'
              : 'takeTurnNotices(root, target, "继续", by)?.notices.length ?? 0'};
            console.log(JSON.stringify(result));
            break;
          } catch (e) {
            if (e.code !== "RUNNER_JOURNAL_BUSY" || retry > 15) throw e;
            await Bun.sleep(5);
          }
        }
      `;
      const proc = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, HOME: root, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "../../.."),
          OWNWARD_CONFIG_ROOT: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_OVERLAY: "", OWNWARD_V4_OVERLAY: "",
        },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      return { proc, reader: proc.stdout.getReader() };
    });
    await Promise.all(jobs.map(({ reader }) => reader.read()));
    for (const { proc } of jobs) proc.stdin.end();
    return Promise.all(jobs.map(async ({ proc, reader }) => {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        chunks.push(chunk.value);
      }
      const out = Buffer.concat(chunks).toString();
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, err).toBe(0);
      return JSON.parse(out.trim().split("\n").at(-1)!);
    }));
  }
  const recorded = await compete("record");
  expect(new Set(recorded).size).toBe(1);
  expect((await compete("take")).sort()).toEqual([0, 0, 0, 1]);
  expect((await compete("recover")).sort()).toEqual([0, 0, 0, 1]);
  expect(readFileSync(svc.file, "utf8").trim().split("\n").map(row => JSON.parse(row).op))
    .toEqual(["create", "consume", "release", "consume"]);
});

test("安全记录只对未取得写锁的竞争重试，其他故障不盲目重放", () => {
  const root = tempRoot(), svc = noticeService(root);
  const original = svc.record.bind(svc);
  let tries = 0;
  try {
    svc.record = (input) => {
      if (++tries < 3) throw new RunnerJournalBusyError();
      return original(input);
    };
    expect(recordNotice(note, root)?.text).toBe(note.text);
    expect(tries).toBe(3);
    expect(new NoticeService(root).list()).toHaveLength(1);
    tries = 0;
    svc.record = () => { tries++; throw new Error("持久化结果未知"); };
    expect(recordNotice(note, root)).toBeNull();
    expect(tries).toBe(1);
    tries = 0;
    svc.record = () => { tries++; throw new RunnerJournalBusyError(); };
    expect(recordNotice(note, root)).toBeNull();
    expect(tries).toBe(4);
  } finally { svc.record = original; }
});
