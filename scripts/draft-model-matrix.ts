// 检查清单是否漏端、漏项或缺少理由。此命令不运行设备测试，不发版。
import { readFileSync } from "node:fs";

const targets = ["Web", "iOS", "Android", "macOS 源码", "macOS 内置", "macOS 远程", "Windows 内置", "Windows 远程"];
const cases = ["主机来源", "同包两次更新", "点选回填", "回退"];
export function auditMatrix(markdown: string) {
  const all = markdown.split("\n").filter(line => line.startsWith("|")).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
  const missing: string[] = [], failed: string[] = [], untested: string[] = [], na: string[] = [], passed: string[] = [];
  const header = all.findIndex(row => row.join("|") === ["端", ...cases, "证据或限制"].join("|"));
  if (header < 0) missing.push("清单表头或列顺序错误");
  const rows = all.slice(header + 2);
  for (const target of targets) {
    const matches = rows.filter(row => row[0] === target);
    if (matches.length !== 1 || matches[0].length !== cases.length + 2 || !matches[0].at(-1)) {
      missing.push(target);
      continue;
    }
    cases.forEach((name, index) => {
      const key = target + " / " + name;
      const value = matches[0][index + 1];
      if (value === "通过") passed.push(key);
      else if (value === "失败") failed.push(key);
      else if (value === "未测") untested.push(key);
      else if (/^不适用（\s*\S.*）$/.test(value)) na.push(key);
      else missing.push(key);
    });
  }
  return { missing, failed, untested, na, passed };
}

if (import.meta.main) {
  const path = Bun.argv.slice(2).find(x => !x.startsWith("--")) ?? new URL("../docs/draft-model-results.md", import.meta.url);
  const result = auditMatrix(readFileSync(path, "utf8"));
  console.log(JSON.stringify(result, null, 2));
  if (result.missing.length || result.failed.length || (Bun.argv.includes("--require-tested") && result.untested.length)) process.exitCode = 1;
}
