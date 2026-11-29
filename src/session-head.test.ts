// A4（W8）：「全部」里旁观行的标题与项目名。样例取自 2026-11-04 预发布 4519 /api/cc/sessions 里露 UUID / 注入说明 / hashDir 的那些会话
import { describe, expect, test } from "bun:test";
import { rawField, scanHead } from "./cc-sessions.ts";
import { scanCodexHead } from "./codex-sessions.ts";
import { humanText, projectFromHashDir, sessionTitle } from "./session-head.ts";

const L = (o: unknown) => JSON.stringify(o);
const user = (content: unknown, extra: Record<string, unknown> = {}) => L({ type: "user", message: { role: "user", content }, cwd: "/Users/dev/workspace/private/ownward", entrypoint: "cli", ...extra });

describe("humanText", () => {
  test("剥开头的 <tag>…</tag> 块取剩下的真话；只有标签 → 空", () => {
    expect(humanText("<command-name>/effort</command-name>\n  <command-message>effort</command-message>\n  <command-args></command-args>")).toBe("");
    expect(humanText("<local-command-stdout>Set effort level to xhigh</local-command-stdout>")).toBe("");
    expect(humanText("<system-reminder>x</system-reminder>\n看下这个项目当前的能力")).toBe("看下这个项目当前的能力");
    expect(humanText("[Image #1]\n\n这种内部的 UI 问题也需要修复")).toBe("这种内部的 UI 问题也需要修复");
    expect(humanText("<unclosed 后面没有闭合")).toBe("<unclosed 后面没有闭合");   // 剥不动就原样保留
    expect(humanText("<br> 你好")).toBe("<br> 你好");
    expect(humanText("<foo>outer <foo>inner</foo> tail</foo> after")).toBe("after");   // 同名嵌套按深度配对，不漏出「tail</foo>」
    expect(humanText("<system-reminder>读窗在这里切断了")).toBe("");                    // 没闭合的脚手架标签仍不当人话
    expect(humanText("把 <b>粗体</b> 放中间不算开头")).toBe("把 <b>粗体</b> 放中间不算开头");
    expect(humanText("/compact")).toBe("");
    expect(humanText("/tmp 满了怎么办")).toBe("/tmp 满了怎么办");
  });
  test("Codex 注入的 AGENTS.md 说明、环境上下文不是人话", () => {
    expect(humanText("# AGENTS.md instructions for /Users/dev/workspace/\n\n<INSTRUCTIONS>…")).toBe("");
    expect(humanText("<environment_context>\n  <cwd>/x</cwd>\n</environment_context>")).toBe("");
  });
});

describe("scanHead（CC 头部，纯函数）", () => {
  test("首条 user 以本地命令标签开头：不整条丢，往后找到人话", () => {
    const head = [
      L({ type: "session-owner" }),
      user("<local-command-caveat>The command below was run directly</local-command-caveat>", { isMeta: true }),
      user("<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args></command-args>"),
      user("<local-command-stdout>Set effort level to xhigh</local-command-stdout>"),
      user("1.看下这个项目当前的能力，以及现在跑起来的一些问题。"),
    ].join("\n");
    expect(scanHead(head)).toEqual({ cwd: "/Users/dev/workspace/private/ownward", firstUser: "1.看下这个项目当前的能力，以及现在跑起来的一些问题。", entrypoint: "cli", cutUser: false });
  });
  test("贴图的 user 行被读窗截断：从截断行里按字面取第一段 text", () => {
    const full = user([{ type: "text", text: "[Image #1]\n\n这种内部的 UI 问题也需要修复" }, { type: "image", source: { data: "A".repeat(5000) } }]);
    const r = scanHead(full.slice(0, 600));
    expect(r).toMatchObject({ firstUser: "这种内部的 UI 问题也需要修复", cutUser: true });
    expect(r.entrypoint).toBe("");   // entrypoint 排在 message 后面，被切掉了——调用方去尾部找
  });
  test("daemon 的 claude -p：先一行带整段 prompt 的 queue-operation（截断）也不当人话", () => {
    const head = [L({ type: "session-owner" }), L({ type: "queue-operation", content: "把这次开发会话总结成工作日志条目。".repeat(200) }).slice(0, 300)].join("\n");
    expect(scanHead(head)).toEqual({ cwd: "", firstUser: "", entrypoint: "", cutUser: false });
  });
  test("rawField：转义在正文里的 \"cwd\" 不命中；partial 取到切口", () => {
    expect(rawField(L({ message: { content: 'say "cwd":"/evil"' }, cwd: "/real" }), "cwd")).toBe("/real");
    expect(rawField('{"text":"半截的话\\n还在', "text", true)).toBe("半截的话\n还在");
    expect(rawField('{"text":"半截', "text")).toBe("");
  });
});

describe("scanCodexHead", () => {
  test("跳过 AGENTS.md 说明与 <environment_context>，取下一条真实 user", () => {
    const msg = (text: string) => L({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    const head = [
      L({ type: "session_meta", payload: { id: "r1", cwd: "/Users/dev/workspace/.worktrees/internal-v3", originator: "codex-tui" } }),
      msg("# AGENTS.md instructions for /Users/dev/workspace/.worktrees/internal-v3\n\n<INSTRUCTIONS>long</INSTRUCTIONS>"),
      msg("<environment_context>\n<cwd>/x</cwd>\n</environment_context>"),
      msg("修一下列表的标题截断"),
    ].join("\n");
    expect(scanCodexHead(head)).toMatchObject({ id: "r1", title: "修一下列表的标题截断", originator: "codex-tui" });
  });
});

describe("标题与项目名", () => {
  test("title = 首问第一子句按标题规则截；没有人话 →「<项目> 的会话」，不露 UUID", () => {
    expect(sessionTitle("1.看下这个项目当前的能力，以及现在跑起来的一些问题。", "ownward")).toBe("1.看下这个项目当前的能力");
    expect(sessionTitle("https://github.com/lobehub/lobehub \n\n看看这个项目好不好用，我在 ownward 2.0 本来就是", "ownward")).toBe("github.com/lobehub/lobehub");
    expect(sessionTitle("", "dev")).toBe("dev 的会话");
    expect(sessionTitle("", "")).toBe("目录未知 的会话");
  });
  test("cwd 为空：hashDir 按磁盘还原，取最后一个有意义的段；还原不出 →「目录未知」", () => {
    const dirs = new Set(["/Users", "/Users/dev", "/Users/dev/workspace", "/Users/dev/workspace/private", "/Users/dev/workspace/private/ownward",
      "/Users/dev/workspace/private/ownward/internal", "/Users/dev/workspace/private/ownward/internal/data", "/Users/dev/workspace/private/ownward/internal/data/releases",
      "/Users/dev/workspace/private/ownward/internal/data/releases/977a702081dfba43c075aab057f74f496c4f00b20aa6fa5aea7090be59d91c47",
      "/Users/dev/workspace/core-go-mono", "/Users/dev/workspace/.worktrees", "/Users/dev/workspace/.worktrees/internal-v3-w8-a"]);
    const ex = (p: string) => dirs.has(p);
    expect(projectFromHashDir("-Users-dev-workspace-private-ownward-internal-data-releases-977a702081dfba43c075aab057f74f496c4f00b20aa6fa5aea7090be59d91c47", ex)).toBe("internal");
    expect(projectFromHashDir("-Users-dev-workspace-private-ownward", ex)).toBe("ownward");
    expect(projectFromHashDir("-Users-dev-workspace-core-go-mono", ex)).toBe("core-go-mono");
    expect(projectFromHashDir("-Users-dev-workspace--worktrees-internal-v3-w8-a", ex)).toBe("internal-v3-w8-a");
    expect(projectFromHashDir("-Users-dev-workspace-gone-project", ex)).toBe("目录未知");
    expect(projectFromHashDir("not-a-hashdir", ex)).toBe("目录未知");
  });
});
