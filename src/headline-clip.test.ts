// A1（W8）：标题按词 / 标识符边界截断。用例是 2026-11-04 预发布 4519 /api/work/items 里切坏的生产原话
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { clipSmart, clipTokens, firstClauseOf, isLatin } from "./headline-clip.ts";
import { clipHeadline, firstClause, workHeadline } from "./work-items.ts";

describe("clipTokens", () => {
  test("标识符整串、成对符号整段、其余逐字；尾巴上的 . 不归标识符", () => {
    expect(clipTokens("看 app/erp/go.mod 的")).toEqual(["看", " ", "app/erp/go.mod", " ", "的"]);
    expect(clipTokens("multiply(a, b) 函数")).toEqual(["multiply", "(a, b)", " ", "函", "数"]);
    expect(clipTokens("跑 `ENV=local go test` 吧")).toEqual(["跑", " ", "`ENV=local go test`", " ", "吧"]);
    expect(clipTokens("Fix bug. Then")).toEqual(["Fix", " ", "bug", ".", " ", "Then"]);
    expect(clipTokens("（嵌（套）的）尾")).toEqual(["（嵌（套）的）", "尾"]);
    expect(clipTokens("没闭合（的")).toEqual(["没", "闭", "合", "（", "的"]);
  });
});

describe("clipSmart / clipHeadline：生产原话", () => {
  test("不在标识符中间断", () => {
    // 原来：「之前算过 9 月线上 audio_record_」
    expect(firstClause("之前算过 9 月线上 audio_record_entity 转写的消耗，大概多少？给我通数、字数、输入和输出 token 的量级。")).toBe("之前算过 9 月线上");
    // 原来：「再查一下 app/erp/go.mod 的 mo」
    expect(firstClause("再查一下 app/erp/go.mod 的 module 名(只读,不改文件),按 origin/main 为准,把 module 名报告出来。")).toBe("再查一下 app/erp/go.mod 的");
  });
  test("不在括号 / 反引号里断（第一子句也不在括号里的逗号处断）", () => {
    // 原来：「给 sum.ts 加一个 multiply(a」——第一子句在 (a, b) 的逗号处断了
    expect(firstClauseOf("给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积")).toBe("给 sum.ts 加一个 multiply(a, b) 函数");
    expect(firstClause("给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积，并在 sum.test.ts 里补上测试。")).toBe("给 sum.ts 加一个 multiply");
    // 原来：「在 app/erp 下运行 `ENV=local」
    expect(firstClause("在 app/erp 下运行 `ENV=local go test ./biz/helper/...`，告诉我通过没有、多少用例。只读，不改文件，不 commit，不 push。")).toBe("在 app/erp 下运行");
    expect(firstClauseOf("看「甲，乙」两份，然后")).toBe("看「甲，乙」两份");
  });
  test("Latin 为主（ASCII 字母 ≥ 70%）走按词 40，不只纯 ASCII", () => {
    // 原来：「Enhance error handling i」——gh 给的标题带「…」，不是纯 ASCII，掉进了 24 码点硬切
    const pr = "Enhance error handling in LLMClient by including response body in err…";
    expect(isLatin(pr)).toBe(true);
    expect(workHeadline("pr", pr)).toBe("Enhance error handling in LLMClient by");
    expect(isLatin("feat(agent): 需重跑的链路每小时自动重投")).toBe(false);
    expect(workHeadline("pr", "feat(agent): 需重跑的链路每小时自动重投；岗位文档缺岗位一节时自动补上")).toBe("feat(agent): 需重跑的链路每小时自动");   // 中文为主：24 码点
    expect(workHeadline("pr", "fix(happy-cli): replace workspace:* with semver pin to fix npm install")).toBe("fix(happy-cli): replace workspace:* with");
  });
  test("退出后不到 8 个字：允许整段 token 超出到 ≤ 32；再长才硬切", () => {
    expect(clipHeadline("帮我在仓库里跑 `bun test src/a.test.ts` 看看过没过")).toBe("帮我在仓库里跑 `bun test src/a.test.ts`");   // 31 码点，反引号成对留着
    expect(clipHeadline("先看看 `bun test src/work-items.test.ts` 有没有过")).toBe("先看看 `bun test src");   // 整段到 36 > 32：在 token 里的边界（空白 /）切，不塌成「先看看」（M7）
    const quote = "「这是一个非常非常长的引号里的内容一共超过三十二个字的那种情况吧真的很长」然后呢";
    expect(clipHeadline(quote)).toBe(Array.from(quote).slice(0, 24).join(""));   // 一个字都装不下才按码点硬切
  });
  test("M7（评审原话）：开头就碰到装不下的长 token，在 token 里找边界切，不塌成两个字；ZWJ 组合 emoji 不切半个", () => {
    const c = (x: string) => clipSmart(firstClauseOf(x), 24).text;
    expect(c("看看 /Users/dev/workspace/private/ownward/internal/src/work-items.ts 这个文件为什么报错")).toBe("看看 /Users/dev/workspace/private/ownward");
    expect(c("修复（这里是一段很长很长的说明，解释为什么要改这个地方以及影响范围和回滚方式）然后上线")).toBe("修复（这里是一段很长很长的说明");
    const fam = "👨‍👩‍👧";
    expect(c(`${fam.repeat(6)} 家庭`)).toBe(fam.repeat(4));
    expect(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(c(`看${fam.repeat(8)}`)), (x) => x.segment).every((g) => g === "看" || g === fam)).toBe(true);
  });
  test("clipped：有没有丢内容（前端据此补省略号）", () => {
    expect(clipSmart("短标题！", 24)).toEqual({ text: "短标题", clipped: false });
    expect(clipSmart("给 sum.ts 加一个 multiply(a, b) 函数", 24)).toEqual({ text: "给 sum.ts 加一个 multiply", clipped: true });
  });
});

test("服务端与前端两份逐字相同（web/ 要能单独构建，不能 import src/）", () => {
  expect(readFileSync(join(import.meta.dir, "../web/src/work/headline-clip.ts"), "utf8")).toBe(readFileSync(join(import.meta.dir, "headline-clip.ts"), "utf8"));
});
