// 本机可见的独立 Chrome。浏览器持有登录态，daemon 只经父子进程私有管道使用专窗。
// 不连接用户常用 Chrome 的调试端口，不读 Cookie，不调用 BOSS 内部接口。
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { modeBitsClear, ownedByCurrentUser } from "../../../src/posix-owner.ts";
import { bossPage, type PageRequest, type PageResult } from "./page.ts";
import { BossBlock, type Action, type BossBrowser, type Job, type Observation } from "./types.ts";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const ORIGIN = "https://www.zhipin.com";
const accountOf = (id: string) => createHash("sha256").update(id).digest("hex");
const disconnected = () => new BossBlock("browser");
interface Transport {
  dead: boolean;
  call(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  close(): void;
}

function chromePipe(profile: string): Transport {
  for (const dir of [dirname(profile), profile]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownedByCurrentUser(stat) || !modeBitsClear(stat, 0o077)) throw disconnected();
  }
  // Chrome 的 CDP JSON 协议使用 fd 3 读、fd 4 写、NUL 分帧。路径作为独立 argv 传入。
  const child = Bun.spawn(["/bin/sh", "-c", 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', "boss-chrome",
    CHROME, "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
    "--disable-sync", "--disable-extensions", "--user-data-dir=" + profile, "about:blank"], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR, PATH: "/usr/bin:/bin" },
  });
  let seq = 0;
  const waiting = new Map<number, (result?: any) => void>();
  const pipe: Transport = {
    dead: false,
    call(method, params = {}, sessionId) {
      if (pipe.dead) throw disconnected();
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(pipe.close, 20_000);
        waiting.set(id, result => {
          clearTimeout(timeout);
          waiting.delete(id);
          if (result) resolve(result);
          else reject(disconnected());
        });
        try {
          child.stdin.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
          void Promise.resolve(child.stdin.flush()).catch(pipe.close);
        } catch { pipe.close(); }
      });
    },
    close() {
      if (pipe.dead) return;
      pipe.dead = true;
      for (const finish of waiting.values()) finish();
      // 关闭管道让 Chrome 正常写回专用配置，超时才终止进程。
      try { void Promise.resolve(child.stdin.end()).catch(() => {}); } catch { /* 已断开 */ }
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5000);
      kill.unref();
      void child.exited.then(() => clearTimeout(kill));
    },
  };
  void child.exited.then(pipe.close);
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of child.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 4 * 1024 * 1024) break;
        let end: number;
        while ((end = buffer.indexOf("\0")) >= 0) {
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          waiting.get(message.id)?.(message.result);
        }
      }
    } finally { pipe.close(); }
  })().catch(pipe.close);
  return pipe;
}

export class ChromeBoss implements BossBrowser {
  private client?: Transport;
  constructor(private profileDir: string, private launch = chromePipe) {}
  private pipe() {
    try {
      if (!this.client || this.client.dead) this.client = this.launch(this.profileDir);
      return this.client;
    } catch { throw disconnected(); }
  }
  close() { this.client?.close(); }
  async login() {
    await this.pipe().call("Target.createTarget", { url: ORIGIN + "/web/geek/jobs" });
  }
  async account() {
    return this.withPage(ORIGIN + "/web/geek/jobs", tab => tab.identify());
  }

  // 只操作本轮新建标签页；同一流程绝不跨进程重连/重放，验证或限流页留给本人处理。
  private async withPage<T>(url: string, fn: (tab: BossTab) => Promise<T>): Promise<T> {
    const c = this.pipe();
    const { targetId } = await c.call("Target.createTarget", { url: "about:blank" });
    const targets = [targetId];
    let keep = false;
    try {
      const tab = new BossTab(c, targets);
      await tab.attach(targetId, url);
      return await fn(tab);
    } catch (e) {
      keep = e instanceof BossBlock && ["challenge", "login", "limit"].includes(e.code);
      throw e;
    } finally {
      if (!keep && !c.dead) {
        for (const id of targets) await c.call("Target.closeTarget", { targetId: id }).catch(() => {});
      }
    }
  }

  async search(url: string) {
    const u = new URL(url);
    if (u.origin !== ORIGIN || u.pathname !== "/web/geek/jobs" || u.username || u.password || u.hash) throw new BossBlock("layout");
    return this.withPage(url, async tab => {
      const account = await tab.identify();
      const list = async () => (await tab.awaitPage({ op: "list", url }))?.jobs;
      const before = await list();
      await Bun.sleep(550);
      const jobs = await list();
      if (!before || !jobs || JSON.stringify(before) !== JSON.stringify(jobs)) throw new BossBlock("layout");
      return { account, jobs };
    });
  }

  inspect(job: Job, account: string, previewGreeting?: string) {
    return this.visit(job, account, undefined, previewGreeting);
  }
  send(job: Job, account: string, action: Action, content: string, guard: (commit?: boolean) => void) {
    return this.visit(job, account, { action, content, guard });
  }

  private async visit(job: Job, account: string, send?: { action: Action; content: string; guard: (commit?: boolean) => void }, previewGreeting?: string): Promise<Observation> {
    if (!account || !/^[\w-]{6,128}$/.test(job.id) || job.url !== ORIGIN + "/job_detail/" + job.id + ".html")
      throw new BossBlock("layout");
    // 传入的参数可能是完整台账行，严禁把事件、手工记录及附件授权串行化到浏览器。
    const { id, url, title, company, city, salary } = job;
    job = { id, url, title, company, city, salary };
    return this.withPage(job.url, async tab => {
      if (await tab.identify() !== account) throw new BossBlock("account");
      const detail = (await tab.awaitPage({ op: "detail", job, content: previewGreeting }))?.observation;
      if (!detail) return { contact: "unknown", resume: "unknown", reason: "职位页缺少可核实的沟通状态" };
      // 预览只打开样本职位页，不进入聊天，也不触发已读。
      if (previewGreeting !== undefined) return detail;
      if (send?.action === "greet") {
        if (detail.contact !== "new") return detail;
        // 给异步加载的既有会话留出时间。页面内部在点击的同一 JS 任务中再校验账号、岗位和按钮。
        await Bun.sleep(700);
        const outcome = await tab.read({ op: "greet", job, content: send.content }, () => send.guard(true));
        if (outcome.observation) return outcome.observation;
        if (!outcome.clicked) throw new BossBlock("layout");
        return (await tab.awaitPage({ op: "receipt", job }))?.observation
          ?? { contact: "unknown", resume: "unknown", reason: "未取得招呼送达回执，请核实" };
      }
      if (detail.contact !== "contacted") return detail;
      if (!(await tab.read({ op: "chat", job })).clicked) return { ...detail, reason: "该职位的沟通入口不可用" };
      const progress = await tab.readChat(job);
      if (!progress) return { ...detail, reason: "已沟通，无法核实当前会话的岗位或进展" };
      if (send?.action !== "resume" || progress.resume !== "ready") return progress;
      if (!send.content) throw new BossBlock("content");
      for (const op of ["choose", "select", "submit"] as const) {
        const outcome = await tab.read({ op, job, content: send.content }, () => send.guard(op === "submit"));
        if (outcome.observation) return outcome.observation;
        if (!outcome.clicked && !outcome.selected) throw new BossBlock("content");
        if (op !== "submit") await Bun.sleep(500);
      }
      const receipt = await tab.awaitPage({ op: "progress", job }, r =>
        r.observation?.resume === "sent" || r.observation?.resume === "requested");
      return receipt?.observation ?? { ...progress, resume: "unknown", reason: "未取得附件发送回执，请核实" };
    });
  }
}

class BossTab {
  private session?: string;
  private identity?: string;
  private token = crypto.randomUUID();
  private world?: { loader: string; id: number };
  constructor(private c: Transport, private tabs: string[]) {}
  async attach(targetId: string, url?: string) {
    const { sessionId } = await this.c.call("Target.attachToTarget", { targetId, flatten: true });
    this.session = sessionId;
    this.world = undefined;
    if (url) {
      const nav = await this.c.call("Page.navigate", { url }, sessionId);
      if (nav.errorText || nav.isDownload) throw disconnected();
    }
  }
  async identify() {
    const page = await this.awaitPage({ op: "identity" });
    if (!page?.identity) throw new BossBlock("layout");
    this.identity = page.identity;
    return accountOf(page.identity);
  }
  async read(input: PageRequest, guard?: () => void): Promise<PageResult> {
    const session = this.session;
    const { frameTree } = await this.c.call("Page.getFrameTree", {}, session);
    if (frameTree.frame.url === "about:blank") return { waiting: true };
    if (!this.world || this.world.loader !== frameTree.frame.loaderId) {
      const { executionContextId } = await this.c.call("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "ownward-boss" }, session);
      this.world = { loader: frameTree.frame.loaderId, id: executionContextId };
    }
    const args = JSON.stringify({ ...input, identity: this.identity, token: this.token });
    const expression = "(" + bossPage.toString() + ")(" + args + ",document,location)";
    guard?.();
    const reply = await this.c.call("Runtime.evaluate", { expression, contextId: this.world.id, returnByValue: true }, session);
    const value: PageResult = reply.result?.value;
    if (reply.exceptionDetails || !value) throw new BossBlock("layout");
    if (value.blocked) throw new BossBlock(value.blocked);
    return value;
  }
  async awaitPage(input: PageRequest, accept = (r: PageResult) => !r.waiting) {
    for (let i = 0; i < 22; i++) {
      const result = await this.read(input);
      if (accept(result)) return result;
      await Bun.sleep(400);
    }
  }
  async readChat(job: Job) {
    // 「继续沟通」可能同页跳转，也可能从当前职位页新开聊天标签页。
    for (let i = 0; i < 16; i++) {
      await Bun.sleep(400);
      if (this.tabs.length === 1) {
        const { targetInfos } = await this.c.call("Target.getTargets");
        const opened = targetInfos.filter((t: any) => t.type === "page" && t.openerId === this.tabs[0] && t.url.startsWith(ORIGIN + "/web/geek/chat"));
        if (opened.length > 1) throw new BossBlock("layout");
        if (opened.length) {
          this.tabs.push(opened[0].targetId);
          await this.attach(opened[0].targetId);
        }
      }
      const result = await this.read({ op: "progress", job });
      if (result.observation) return result.observation;
      if (result.needsView) return this.verifyView(job);
    }
  }

  private async verifyView(job: Job) {
    const opener = this.tabs.at(-1);
    const before = new Set((await this.c.call("Target.getTargets")).targetInfos.map((t: any) => t.targetId));
    if (!(await this.read({ op: "view", job })).clicked) return;
    for (let i = 0; i < 10; i++) {
      await Bun.sleep(350);
      const { targetInfos } = await this.c.call("Target.getTargets");
      const opened = targetInfos.filter((t: any) => t.type === "page" && t.openerId === opener && !before.has(t.targetId));
      if (!opened.length || opened[0].url === "about:blank") continue;
      if (opened.length !== 1 || opened[0].url.split(/[?#]/)[0] !== job.url) return;
      this.tabs.push(opened[0].targetId);
      const child = new BossTab(this.c, this.tabs);
      await child.attach(opened[0].targetId);
      if (await child.identify() !== accountOf(this.identity!)) throw new BossBlock("account");
      if ((await child.awaitPage({ op: "detail", job }))?.observation?.contact !== "contacted") return;
      return (await this.read({ op: "progress", job, verifiedView: true })).observation;
    }
  }
}
