// 面板「本轮」：段 → 轮的时间窗匹配与兜底判定（turns.ts 纯逻辑）
import { expect, test } from "bun:test";
import { splitConversation } from "../conversation/split.ts";
import { firstUserTs, turnForSegment, turnView, unavailableText, type TurnSummary } from "./turns.ts";

const at = (s: number) => new Date(Date.UTC(2026, 10, 4, 8, 0, 0) + s * 1000).toISOString();
const turn = (n: number, startS: number, o: Partial<TurnSummary> = {}): TurnSummary => ({ n, commandId: `c${n}`, startedAt: at(startS), endedAt: at(startS + 5), files: [], add: 0, del: 0, complete: true, ...o });
const msgs = [
  { role: "system", text: "会话开始", ts: at(-30) },
  { role: "user", text: "第一轮", ts: at(0) }, { role: "assistant", text: "好了", ts: at(10) },
  { role: "user", text: "第二轮", ts: at(60) }, { role: "assistant", text: "也好了", ts: at(70) },
];
const segs = splitConversation(msgs as any);

test("段首条 user 的 ts：段首之前并进来的系统消息不算", () => {
  expect(segs.length).toBe(2);
  expect(firstUserTs(msgs as any, segs[0])).toBe(Date.parse(at(0)));
  expect(firstUserTs(msgs as any, segs[1])).toBe(Date.parse(at(60)));
  expect(firstUserTs([{ role: "user", text: "x" }] as any, { main: [0] })).toBeNull();
});

test("按时间窗对：[ts − 5s, 下一段首条 user ts)，不按下标", () => {
  const turns = [turn(1, 1), turn(2, 61)];
  expect(turnForSegment(msgs as any, segs, 0, turns)?.commandId).toBe("c1");
  expect(turnForSegment(msgs as any, segs, 1, turns)?.commandId).toBe("c2");
  // 轮的开始比 user 消息早 4s（daemon 先起轮再落消息）：还算；早 6s：不算
  expect(turnForSegment(msgs as any, segs, 1, [turn(1, 56)])?.commandId).toBe("c1");
  expect(turnForSegment(msgs as any, segs, 1, [turn(1, 54)])).toBeNull();
  // 下标错位（前面多一轮接力轮，第二段对的是 n=3）
  const relay = [turn(1, 1), turn(2, 30), turn(3, 62)];
  expect(turnForSegment(msgs as any, segs, 1, relay)?.n).toBe(3);
  // 窗口里有两轮：取最早的
  expect(turnForSegment(msgs as any, segs, 0, [turn(2, 30), turn(1, 2)])?.n).toBe(1);
  // 下一段的开始不属于上一段（右开）
  expect(turnForSegment(msgs as any, segs, 0, [turn(1, 60)])).toBeNull();
  // 最后一段没有上界
  expect(turnForSegment(msgs as any, segs, 1, [turn(9, 3600)])?.n).toBe(9);
});

test("排队合并：一段里两条 user，只看第一条", () => {
  const m = [{ role: "user", text: "a", ts: at(0) }, { role: "user", text: "b", ts: at(20) }, { role: "assistant", text: "ok", ts: at(30) }];
  const s = splitConversation(m as any);
  expect(s.length).toBe(1);
  expect(turnForSegment(m as any, s, 0, [turn(1, 0)])?.n).toBe(1);
});

test("对不上的情况：没有 turns、空数组、段号越界、时间戳坏了", () => {
  expect(turnForSegment(msgs as any, segs, 0, null)).toBeNull();
  expect(turnForSegment(msgs as any, segs, 0, [])).toBeNull();
  expect(turnForSegment(msgs as any, segs, 5, [turn(1, 1)])).toBeNull();
  expect(turnForSegment(msgs as any, segs, 0, [turn(1, 1, { startedAt: "bad" })])).toBeNull();
});

test("兜底判定：没对上 / unavailable / 400 TURN_DIFF_UNAVAILABLE → 推测；其余 → 精确（空 files 也是精确的「没改动」）", () => {
  expect(turnView(null)).toEqual({ mode: "guess", reason: "" });
  expect(turnView(turn(1, 0, { unavailable: "START_SNAPSHOT_MISSING" }))).toEqual({ mode: "guess", reason: "快照缺失" });
  expect(turnView(turn(1, 0, { unavailable: "CWD_MISSING" }))).toEqual({ mode: "guess", reason: "工作目录已不存在" });
  expect(turnView(turn(1, 0, { unavailable: "TREE_GONE" }))).toEqual({ mode: "guess", reason: "对象已被清理" });
  expect(turnView(turn(1, 0), "TURN_DIFF_UNAVAILABLE")).toEqual({ mode: "guess", reason: "没有可比的快照" });
  const ok = turn(1, 0, { files: [] });
  expect(turnView(ok)).toEqual({ mode: "exact", turn: ok });
  expect(turnView(ok, "SOMETHING_ELSE").mode).toBe("exact");   // 别的错误不整页退回，在文件行下照实写
  expect(unavailableText("END_SNAPSHOT_MISSING")).toBe("快照缺失");
  expect(unavailableText("WHATEVER")).toBe("快照没拍成");
});
