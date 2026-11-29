// 验证命令识别：汇报卡上「✓ 通过 / ✗ 失败」的唯一来源。认错了就是假成功（规则 9），所以把吞退出码的写法逐个钉住。
import { describe, expect, test } from "bun:test";
import { classifyVerifyCommand as c, claudeBashExit, verifyOutcome } from "./verify-commands.ts";

describe("classifyVerifyCommand", () => {
  test("认得出常见的测试 / 验证 / 类型检查命令", () => {
    expect([
      "./verify.sh", "cd /w/x && ./verify.sh", "bash scripts/verify.sh", "bun test $PWD/src/a.test.ts", "npm test", "pnpm run typecheck",
      "npx vitest run", "python -m pytest -q", "go test ./...", "cargo clippy", "./gradlew :app:testReleaseUnitTest", "mvn -q verify",
      "xcodebuild -scheme X test", "swift test", "make check", "bunx tsc --noEmit -p .", "own stage --ref ownward/x",
      "bun run verify", "flutter test", "uv run pytest -x", "FOO=1 timeout 600 bun test", "timeout --preserve-status 600 ./verify.sh",
    ].map((x) => c(x)?.label)).toEqual([
      "verify.sh", "verify.sh", "verify.sh", "bun test", "npm test", "pnpm typecheck", "vitest", "pytest", "go test", "cargo clippy",
      "gradle testReleaseUnitTest", "mvn verify", "xcodebuild test", "swift test", "make check", "tsc --noEmit", "own stage",
      "bun verify", "flutter test", "pytest", "bun test", "verify.sh",
    ]);
  });
  test("不是验证命令的不认", () => {
    for (const x of ["ls -la", "git status", "bun run build", "cat test.txt", "own stage status", "grep -r test src", "./gradlew assembleDebug"]) expect(c(x)).toBeNull();
  });
  test("只是提到测试命令的不算跑过：读脚本、grep、提交信息、echo——它们退出 0 不代表测试通过", () => {
    for (const x of ["cat ./verify.sh", "sed -n 1,40p verify.sh", 'grep -n "bun test" package.json', 'git commit -m "fix: make bun test pass"', "ls src/*jest*", "echo pytest", "vim verify.sh"]) expect(c(x)).toBeNull();
  });
  test("明确不跑测试的写法不算：gradle -x test、mvn -DskipTests、只收集 / 只编译 / 列清单 / 看帮助", () => {
    for (const x of [
      "./gradlew assembleRelease -x test", "./gradlew build --exclude-task test", "mvn -q verify -DskipTests", "mvn verify -Dmaven.test.skip=true",
      "pytest --collect-only -q", "pytest --co", "cargo test --no-run", "go test -run '^$' ./...", "go test -c ./pkg", "jest --listTests", "vitest list", "bun test --help",
    ]) expect([x, c(x)]).toEqual([x, null]);
    expect(c("mvn verify -DskipTests=false")?.label).toBe("mvn verify");
    expect(c("./gradlew test -x lint")?.label).toBe("gradle test");
  });
  test("scope 是实际跑的那一段（去掉壳和重定向），同名不同范围的分得开", () => {
    expect(c("cd /w && FOO=1 timeout 600 bun test src/x.test.ts 2>&1")?.scope).toBe("bun test src/x.test.ts");
    expect(c("bun test > /tmp/out.log 2>&1")?.scope).toBe("bun test");
    expect(c("(cd /w && ./verify.sh)")?.scope).toBe("./verify.sh");
  });
  test("退出码就是它的：单独跑、cd 之后跑、带重定向、结尾分号、注释、|| exit 1", () => {
    for (const x of ["bun test", "cd /w && bun test", "bun test 2>&1", "bun test > /tmp/out.log 2>&1", "./verify.sh &> log", "bun test;", "bun test # all", "bun test || exit 1", "export CI=1 && bun test"]) expect([x, c(x)?.trust]).toEqual([x, "exit"]);
  });
  test("管道 / || / ; / 换行 / 后台会吞掉退出码：看不出结果", () => {
    for (const x of [
      "bun test 2>&1 | tail -20", "./verify.sh | tee log", "npm test || true", "pytest; echo done", "go test ./... &",
      "bun test && echo PASS || echo FAIL", "bun test && echo ok; echo done", "bun test\necho \"exit=$?\"", "a || bun test",
      "(cd /w && bun test) 2>&1 | tail", "bun test |& tail", "! bun test",
    ]) expect([x, c(x)?.trust]).toEqual([x, "none"]);
  });
  test("开了 pipefail：管道不再吞，但后面的命令自己也可能非零（grep 没匹配退 1），只信通过；任何 || 照样吞", () => {
    expect(c("set -o pipefail; bun test 2>&1 | tail -5")?.trust).toBe("pass-only");
    expect(c("set -euo pipefail\nbun test | tail")?.trust).toBe("pass-only");
    expect(c("bash -o pipefail -c 'bun test | tail'")?.trust).toBe("pass-only");
    expect(c("set -o pipefail; bun test | tail || true")?.trust).toBe("none");
    expect(c("set -o pipefail; bun test | tail || echo failed")?.trust).toBe("none");
    expect(c("set -o pipefail; set +o pipefail; bun test | tail")?.trust).toBe("none");   // 以最后一次 set 为准
  });
  test("前后还 && 了别的命令：只认通过，不认失败（build 挂了它根本没跑，也是非零）", () => {
    // source / nvm use 也会挂：挂了测试根本没跑，非零不能记成测试失败
    for (const x of ["bun test && bun run build", "bun test && echo ok", "bun run build && bun test", "nvm use 22 && npm test", "source .venv/bin/activate && pytest -q"]) expect([x, c(x)?.trust]).toEqual([x, "pass-only"]);
  });
  test("shell 包一层（Codex 的命令都这样）：拆开认里面那段", () => {
    expect(c("/bin/zsh -lc 'cd /w && bun test'")).toEqual({ label: "bun test", trust: "exit", scope: "bun test" });
    expect(c(`bash -lc "bun test 2>&1 | tail -5"`)?.trust).toBe("none");
    expect(c("/bin/zsh -lc 'cat verify.sh'")).toBeNull();
  });
  test("rtk：只有 rtk proxy 原样透传退出码；其余子命令（实测 rtk test 把失败吞成 0）只能说看不出", () => {
    expect(c("rtk proxy bun test")?.trust).toBe("exit");
    expect(c("rtk test bun test")).toEqual({ label: "bun test", trust: "none", scope: "bun test" });
    expect(c("rtk bun test")?.trust).toBe("none");
  });
});

describe("claudeBashExit", () => {
  test("真跑过的失败以 Exit code 开头；被拦 / 被拒没跑；超时、转后台没跑完", () => {
    expect(claudeBashExit(false, "3 pass")).toBe("ok");
    expect(claudeBashExit(undefined, "")).toBe("ok");
    expect(claudeBashExit(true, "Exit code 1\n1 fail")).toBe("fail");
    expect(claudeBashExit(true, "<tool_use_error>Blocked: sleep 30</tool_use_error>")).toBe("not-run");
    expect(claudeBashExit(true, "The user doesn't want to proceed with this tool use.")).toBe("not-run");
    expect(claudeBashExit(true, "Exit code 143\nCommand timed out after 2m 0s")).toBe("unfinished");
    expect(claudeBashExit(false, "Command running in background with ID: b1. Output is being written to: /tmp/x")).toBe("unfinished");
  });
});

describe("verifyOutcome", () => {
  test("exit：成败都可信；pass-only：只认通过；none：一律看不出", () => {
    expect([verifyOutcome("exit", true), verifyOutcome("exit", false)]).toEqual([true, false]);
    expect([verifyOutcome("pass-only", true), verifyOutcome("pass-only", false)]).toEqual([true, null]);
    expect([verifyOutcome("none", true), verifyOutcome("none", false)]).toEqual([null, null]);
  });
  test("没跑完 / 没跑：不管多可信都不下结论", () => {
    expect([verifyOutcome("exit", "unfinished"), verifyOutcome("exit", "not-run"), verifyOutcome("exit", "fail"), verifyOutcome("exit", "ok")]).toEqual([null, null, false, true]);
  });
});
