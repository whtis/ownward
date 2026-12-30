// 只读预览 Codex 旁观。终答表只提供索引，不凭「已投递」的自然语言或点击意图认定成功。
// 通用旁观窗口有意过滤了 function_call_output，这里还需逐条核对同一会话的浏览器回执。
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { codexSessionRoots } from "../../../src/host-homes.ts";
import { CodexRolloutDecoder } from "../../../src/providers/transcript-history.ts";
import type { Job, PastContact } from "./types.ts";

type Target = { title: string; company: string };
type Receipt = Target & {
  at: number;
  id: string;
  greeting?: string;
  intro?: { at: number; text: string; city: string };
};
type Card = Target & { at: number; details?: Job };
const urlOf = (id: string) => `https://www.zhipin.com/job_detail/${id}.html`;
const hhmm = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(11, 16);

// 只读调用参数中的目标字面量，不求值、不回放。多次点击合在一个工具输出时无法配对。
function targetOf(args: string): Target | null {
  let code: unknown;
  try { code = JSON.parse(args).code; } catch { return null; }
  if (typeof code !== "string") return null;
  const matches = [...code.matchAll(/await (?:apply(?:Job)?|contact)\(['"]([^'"\n]{1,120})['"](?:,\s*['"]([^'"\n]{1,100})['"])?/g)];
  return matches.length === 1 ? { title: matches[0][1], company: matches[0][2] || "" } : null;
}

// 仅配对浏览器同一条 link、同一个卡片对象或详情页地址与紧邻的标题字段。
// 不能把链接前后几行当作卡片，那里可能已经是相邻的推荐职位了。
function collectCards(text: string, at: number, cards: Map<string, Card>, indices: Map<string, Card>) {
  const add = (id: string, title: string, company = "", details?: Job) => {
    cards.set(id, { at, title, company, details });
  };
  for (const [, title, id, salary, company, area] of text.matchAll(/t: '([^'\n]{1,120})',\s*u: 'zhipin\.com\/job_detail\/([\w-]{12,80})\.html',\s*p: '([^'\n]{1,40})',\s*c: '([^'\n]{1,100})',\s*l: '([^'\n]{1,80})'/g)) {
    add(id, title, company, { title, id, url: urlOf(id), salary, company, city: area.split("·")[0] });
  }
  for (const [, index, title, id] of text.matchAll(/(?:^|Output:)[\t ]*'?(\d+) link ([^\n]{1,120}?), Value: (?:https:\/\/)?(?:www\.)?zhipin\.com\/job_detail\/([\w-]{12,80})\.html(?=[?'"\s]|$)/gm)) {
    const previous = indices.get(index);
    add(id, title, previous && previous.title === title && at >= previous.at && at - previous.at <= 15_000 ? previous.company : "");
  }
  // 同一列表可能有多个完全同名的职位。只允许紧邻的上一帧以相同 AX 编号和完整标题补充公司。
  indices.clear();
  for (const [, index, title, company] of text.matchAll(/(?:^|Output:)(\d+) ([^\n]{1,120}?) [\d-]+K(?:·\d+薪)? (\S+) \S+$/gm)) {
    indices.set(index, { at, title, company });
  }
  for (const [, id, title] of text.matchAll(/(?:^|Output:)zhipin\.com\/job_detail\/([\w-]{12,80})\.html text ([^\n]{1,120}?) [\d-]+K(?:·\d+薪)?$/gm)) {
    add(id, title);
  }
  for (const [, title, id] of text.matchAll(/\[\s*'([^'\n]{1,120})',\s*'zhipin\.com\/job_detail\/([\w-]{12,80})\.html',/g)) {
    add(id, title);
  }
  for (const [, id, title] of text.matchAll(/\[\s*'zhipin\.com\/job_detail\/([\w-]{12,80})\.html',\s*'\d+ heading ([^'\n]{1,120}?), Value: 1\b/g)) {
    add(id, title);
  }
  for (const [, title, company, id] of text.matchAll(/\d+ HTML content 「([^」\n]{1,120})招聘」_([^\n]{1,100}?)招聘-BOSS直聘, URL: zhipin\.com\/job_detail\/([\w-]{12,80})\.html/g)) {
    add(id, title, company);
  }
}

class SessionEvidence {
  readonly rows: PastContact[] = [];
  private decoder = new CodexRolloutDecoder();
  private calls = new Map<string, Target | null>();
  private cards = new Map<string, Card>();
  private indices = new Map<string, Card>();
  private pending?: Receipt;
  private receipts: Receipt[] = [];
  private draft?: { at: number; receipt: Receipt; text: string; city: string };

  consume(line: string, start: number) {
    if (line.length > 512 * 1024 || !line.includes('"response_item"')) return;
    if (!line.includes('"mcp__cua_repl"') && !(this.calls.size && line.includes('"function_call_output"')) &&
        !line.includes('"final_answer"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const at = Date.parse(row?.timestamp), p = row?.payload;
    if (!p || row.type !== "response_item" || !(at >= start && at < start + 86400_000)) return;
    if (p.type === "function_call" && p.namespace === "mcp__cua_repl" && p.name === "js" && typeof p.call_id === "string") {
      this.calls.set(p.call_id, targetOf(p.arguments));
    } else if (p.type === "function_call_output" && this.calls.has(p.call_id)) {
      const target = this.calls.get(p.call_id);
      this.calls.delete(p.call_id);
      if (!Array.isArray(p.output)) return;
      const text = p.output.filter(x => x?.type === "input_text" && typeof x.text === "string").map(x => x.text).join("\n");
      this.browser(text, at, target);
    } else if (p.type === "message" && p.role === "assistant" && p.phase === "final_answer") {
      this.report(this.decoder.decode(row)?.text || "");
      this.pending = this.draft = undefined;
      this.cards.clear();
      this.indices.clear();
      this.receipts = [];
    }
  }

  private browser(text: string, at: number, target?: Target) {
    if (target) {
      // 在看到终答前就必须已唯一确定 ID。未提供公司的同名候选不能凭终答排除。
      const candidates = [...this.cards].filter(([, c]) => at >= c.at && at - c.at < 120_000 &&
        c.title === target.title && (!c.company || !target.company || c.company === target.company ||
          target.company.includes("猎头") && c.company.startsWith("某")));
      this.pending = candidates.length === 1 ? {
        ...target, company: candidates[0][1].company || target.company, at, id: candidates[0][0],
      } : undefined;
    }
    const attempt = this.pending;
    this.pending = undefined;
    if (attempt && at >= attempt.at && at - attempt.at < 20_000) {
      if (/heading 已向BOSS发送消息/.test(text) && /link 继续沟通/.test(text)) {
        const greeting = text.match(/text ([^\n]{1,1000}) 如需修改打招呼内容/)?.[1];
        this.receipts.push({ ...attempt, at, greeting });
      } else if (text.includes("heading 工作经历不匹配")) {
        const job = this.cards.get(attempt.id)?.details;
        if (job) this.rows.push({ ...job, at, status: "failed", texts: [], reason: "工作经历不匹配" });
      } else if (target && text.includes("link 立即沟通")) {
        this.pending = attempt; // 弹窗可能在下一次读取页面时才出现
      }
    }
    collectCards(text, at, this.cards, this.indices);
    this.messages(text, at);
  }

  private messages(text: string, at: number) {
    // 仅在送达列表里的公司、分钟和刚才的联系唯一对应时补全被裁掉的招呼语。
    for (const [, time, company, body] of text.matchAll(/text (\d\d:\d\d) \S+ (\S+) [^\n]+\n\d+ text \[送达\]\n\d+ text ([^\n]{1,1000})\n/g)) {
      const matches = this.receipts.filter(r => r.company === company && hhmm(r.at) === time);
      if (matches.length === 1 && !matches[0].greeting && this.receipts.some(r => r.greeting === body)) {
        matches[0].greeting = body;
      }
    }
    // 编辑框内容只作对照。必须再看到相同正文紧随送达标记，且编辑框已清空。
    const draft = this.draft;
    this.draft = undefined;
    const sent = text.match(/\d+ text 送达\n\d+ text ([^\n]{1,2000})\n\d+ text entry area \(settable\)(?:\d+ text |\n|$)/);
    if (draft && sent?.[1] === draft.text && at >= draft.at && at - draft.at < 30_000) {
      draft.receipt.intro = { at, text: draft.text, city: draft.city };
    }
    const box = text.match(/\d+ text ([^\n]{1,120}) [\d-]+K(?:·\d+薪)? (\S+)\n\d+ text entry area \(settable\) ([^\n]{1,2000})\n/);
    if (!box) return;
    const matches = this.receipts.filter(r => r.title === box[1] && r.company && text.slice(0, box.index).includes(r.company));
    if (matches.length === 1) this.draft = { at, receipt: matches[0], city: box[2], text: box[3] };
  }

  private report(text: string) {
    let city = "";
    for (const line of text.split("\n")) {
      if (line.startsWith("#")) city = line.match(/^#+\s+([\p{Script=Han}]{2,8})(?:\s|$)/u)?.[1] || "";
      const m = line.match(/^\|[^|]*?\[([^\]\n|]{1,100}) · [^\]\n|]{1,120}\]\(https:\/\/www\.zhipin\.com\/job_detail\/([\w-]{12,80})\.html\)\s*\|\s*([^|]{1,40})\|/);
      if (!m) continue;
      const [, company, id, salary] = m;
      const matches = this.receipts.filter(r => r.id === id && (!r.company || r.company.includes(company)));
      if (matches.length !== 1) continue;
      const { at, title, greeting, intro } = matches[0];
      const messages = [...(greeting ? [{ at, text: greeting }] : []), ...(intro ? [intro] : [])];
      this.rows.push({ id, url: urlOf(id), title, company, salary: salary.trim(), city: intro?.city || city, at,
        status: "greeted", texts: messages.map(m => m.text), textAts: messages.map(m => m.at) });
    }
  }
}

/** 上海自然日，兼顾前一晚开始、跨零点的会话。HTTP 只接受日期，roots 供隔离测试使用。 */
export async function readBossHistory(day: string, roots = codexSessionRoots()): Promise<PastContact[]> {
  const utc = Date.parse(day + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) {
    throw new Error("请选择有效日期");
  }
  const rows = new Map<string, PastContact>();
  let remaining = 512 * 1024 * 1024;
  for (const [, root] of roots) for (const date of [day, new Date(utc - 86400_000).toISOString().slice(0, 10)]) {
    const dir = join(root, ...date.split("-"));
    const files = await readdir(dir, { withFileTypes: true }).catch(e => {
      if (e.code === "ENOENT") return [];
      throw new Error("无法读取本机旁观目录");
    });
    if (!files.length || await realpath(dir) !== join(await realpath(root), ...date.split("-"))) continue;
    for (const file of files) {
      if (!file.isFile() || !/^rollout-.*\.jsonl$/.test(file.name)) continue;
      const session = new SessionEvidence();
      const handle = await open(join(dir, file.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const { size } = await handle.stat();
        remaining -= size;
        if (remaining < 0) throw new Error("旁观文件超过单次读取上限，未导入记录");
        if (!size) continue;
        for await (const line of handle.readLines({ end: size - 1 })) session.consume(line, utc - 8 * 3600_000);
      } finally {
        await handle.close();
      }
      for (const row of session.rows) {
        const prior = rows.get(row.id);
        if (!prior || prior.status === "failed" || row.texts.length > prior.texts.length) rows.set(row.id, row);
      }
    }
  }
  return [...rows.values()].sort((a, b) => b.at - a.at);
}
