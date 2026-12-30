import { add, event, importContacts, LocalStore, observe, type Ledger, type RecordRow } from "./ledger.ts";
import { cleanJob, InputError, localDay, matches, nextTime, settings, timezone } from "./policy.ts";
import { BossBlock, type Action, type BossBrowser, type Dashboard, type Job, type Observation, type PastContact, type Settings } from "./types.ts";

const CATCH_UP_WINDOW_MS = 12 * 3600_000, MAX_TIMER_DELAY_MS = 60_000;

type Scan = { account: string; found: Map<string, Job>; eligible: Set<string> };
type Ticket = { session: string; token: string; expires: number };
type Deps = {
  browser: BossBrowser;
  store: LocalStore;
  history: (day: string) => Promise<PastContact[]>;
  alert: () => void;
  now: () => number;
  installation?: string;
  active?: () => boolean;
};

class Cancelled extends Error {}
const changed = "规则已变更，原候选不再自动投递";
const uncertain = "发送结果未知，已冻结。请刷新进展核对平台回执";

export class BossService {
  private data: Ledger;
  private preview?: Ticket & { scan: Scan; config: Settings };
  private history?: Ticket & { rows: PastContact[] };
  private timer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private stopped = false;
  private broken = false;
  private started = false;
  private epoch = 0;

  constructor(private deps: Deps) {
    this.data = deps.store.read() ?? { revision: 0, entries: [], enabled: false, timezone };
    // 旧版内置任务、重装、升级都不继承外发授权。相同安装正常重启保留原定时计划。
    if (this.data.enabled && this.data.installation !== deps.installation) {
      this.pause("插件安装已变更，自动投递已暂停，请重新预览并确认");
    }
    if (this.data.running) {
      // 下一次时间已在运行前落盘。写出后无回包的一律保留未知，重启不重放。
      this.data.problem = "上次执行被中断，未确认的动作已冻结，请刷新核对";
      delete this.data.running;
      this.persist();
      this.deps.alert();
    }
  }

  private persist() {
    try { this.deps.store.write(this.data); }
    catch {
      this.broken = true;
      this.data.enabled = false;
      this.deps.alert();
      throw new InputError("无法安全保存台账，已停止。请检查磁盘和数据目录后重启");
    }
  }

  private view(): Dashboard {
    const { enabled, settings, nextApply, nextTrack, lastApply, lastTrack, problem } = this.data;
    const entries = this.data.entries.map(({ attachment, contacted, uncertain, imported, ...row }) => row);
    return { enabled, settings, timezone, entries, nextApply, nextTrack, lastApply, lastTrack, problem, busy: this.busy };
  }

  private ticket(session: string): Ticket {
    return { session, token: crypto.randomUUID(), expires: this.deps.now() + 10 * 60_000 };
  }

  private verify(ticket: Ticket | undefined, token: unknown, session: string) {
    if (!ticket || ticket.token !== token || ticket.session !== session || ticket.expires <= this.deps.now())
      throw new InputError("预览已过期，请重新预览");
  }

  private pause(reason?: string) {
    this.epoch++;
    this.preview = undefined;
    this.data.enabled = false;
    this.data.nextApply = this.data.nextTrack = undefined;
    if (reason) this.data.problem = reason;
    this.persist();
    this.arm();
    if (reason) this.deps.alert();
  }

  private async scan(config: Settings, epoch: number): Promise<Scan> {
    const result: Scan = { account: this.data.account || "", found: new Map(), eligible: new Set() };
    for (const rule of config.rules) {
      if (epoch !== this.epoch) throw new Cancelled();
      const page = await this.deps.browser.search(rule.url);
      if (!page.account || (result.account && page.account !== result.account)) throw new BossBlock("account");
      if (!this.data.enabled && !page.jobs.length) throw new InputError("每个搜索链接都需要先读到稳定的职位列表，才能建立基线");
      result.account = page.account;
      for (const raw of page.jobs) {
        const job = cleanJob(raw);
        const prior = result.found.get(job.id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(job)) throw new BossBlock("layout");
        result.found.set(job.id, job);
        if (matches(job, rule)) result.eligible.add(job.id);
      }
    }
    if (epoch !== this.epoch) throw new Cancelled();
    return result;
  }

  private enable(config: Settings, scan: Scan) {
    const data = this.data, now = this.deps.now();
    if (data.enabled) throw new InputError("请先暂停再调整规则");
    if (data.account && data.account !== scan.account) throw new BossBlock("account");
    if (data.settings && JSON.stringify(config.rules) !== JSON.stringify(data.settings.rules)) {
      for (const row of data.entries) {
        if (row.status === "pending" || row.retryable) this.skip(row, changed);
        row.attachment = undefined;
      }
    }
    for (const row of data.entries) if (row.attachment !== config.resume) row.attachment = undefined;
    const seen = new Set(data.entries.map(e => e.id));
    for (const [id, job] of scan.found) {
      if (!seen.has(id)) add(data, job, now, "baseline", "启用时已存在，仅作去重");
    }
    data.account = scan.account;
    data.settings = config;
    data.installation = this.deps.installation;
    data.enabled = true;
    data.problem = undefined;
    data.nextApply = nextTime(config.applyAt, now);
    data.nextTrack = nextTime(config.trackAt, now);
    this.preview = undefined;
    this.persist();
  }

  private skip(row: RecordRow, label: string) {
    row.stopped = true;
    row.retryable = false;
    row.attachment = undefined;
    row.status = "skipped";
    event(row, this.deps.now(), label);
  }

  async command(body: Record<string, any>, session: string): Promise<Dashboard> {
    if (this.broken || this.stopped || this.deps.active?.() === false) throw new InputError("请检查私有台账后重启服务");
    const action = body?.action;
    if (action === "state") return this.view();
    if (action === "pause") { this.pause(); return this.view(); }
    const data = this.data;
    if (action === "skip") {
      const row = data.entries.find(e => e.id === body.id);
      if (!row || row.stopped || row.status === "baseline") throw new InputError("无法跳过此岗位");
      this.skip(row, "本人已跳过，停止此岗位的后续外发");
      this.persist();
      return this.view();
    }
    if (this.busy) throw new InputError("正在操作 BOSS，请稍后再试");
    const epoch = this.epoch;
    this.busy = true;
    let extra: Partial<Dashboard> = {};
    try {
      switch (action) {
        case "login":
          this.preview = undefined;
          await this.deps.browser.login();
          break;
        case "history": {
          if (typeof body.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(body.day) || !Number.isFinite(Date.parse(body.day))
            || localDay(Date.parse(body.day)) !== body.day) throw new InputError("请检查日期");
          const rows = await this.deps.history(body.day);
          this.history = { ...this.ticket(session), rows };
          extra.history = { token: this.history.token, rows };
          break;
        }
        case "import":
          this.verify(this.history, body.token, session);
          importContacts(data, this.history!.rows);
          this.history = undefined;
          this.persist();
          break;
        case "preview": {
          const config = settings(body.settings);
          this.preview = undefined;
          const scan = await this.scan(config, epoch);
          const jobs = [...scan.eligible].map(id => scan.found.get(id)!);
          const sample = jobs.length ? await this.deps.browser.inspect(jobs[0], scan.account, config.greeting) : undefined;
          if (epoch !== this.epoch) throw new Cancelled();
          this.preview = { ...this.ticket(session), config, scan };
          extra.preview = { token: this.preview.token, total: scan.found.size, jobs, sample };
          break;
        }
        case "enable": {
          this.verify(this.preview, body.token, session);
          const config = settings(body.settings);
          if (body.confirmed !== true || JSON.stringify(config) !== JSON.stringify(this.preview!.config))
            throw new InputError("请重新预览并确认当前规则");
          this.enable(config, this.preview!.scan);
          break;
        }
        case "refresh":
          if (!data.account) {
            const account = await this.deps.browser.account();
            if (!account) throw new BossBlock("account");
            if (epoch !== this.epoch) throw new Cancelled();
            data.account = account;
          }
          await this.track(false, epoch);
          data.lastTrack = this.deps.now();
          this.persist();
          break;
        case "retry": {
          const row = data.entries.find(e => e.id === body.id);
          if (!data.enabled || !row?.retryable || row.stopped || row.imported || row.contacted) throw new InputError("无法重试此岗位");
          const obs = await this.deps.browser.inspect(cleanJob(row), data.account!);
          observe(row, obs, this.deps.now());
          if (epoch !== this.epoch || row.stopped || row.contacted || obs.contact !== "new" || row.uncertain) {
            this.persist();
            throw new InputError("未能确认可安全重试，请检查原岗位");
          }
          row.status = "pending";
          row.retryable = false;
          row.reason = undefined;
          event(row, this.deps.now(), "已核实未沟通，待下次匹配时重试");
          this.persist();
          break;
        }
        default: throw new InputError("不支持此操作");
      }
    } catch (error) {
      if (error instanceof BossBlock && data.enabled) this.pause(error.message);
      if (error instanceof Cancelled) throw new InputError("操作已暂停");
      throw error;
    } finally {
      this.busy = false;
      this.arm();
    }
    return { ...this.view(), ...extra };
  }

  private hasRoom(id: string, at: number) {
    const q = this.data.quota;
    return q?.day !== localDay(at) || q.ids.includes(id) || q.ids.length < this.data.settings!.limit;
  }

  private async send(row: RecordRow, action: Action, epoch: number) {
    const { browser, now } = this.deps;
    const d = this.data, config = d.settings!, at = now(), day = localDay(at);
    if (!this.hasRoom(row.id, at) || row.uncertain || row.stopped) return;
    const content = action === "greet" ? config.greeting : row.attachment!;
    let committed = false;
    const guard = (commit = true) => {
      if (epoch !== this.epoch || !d.enabled || row.stopped || this.stopped || this.broken
        || committed || localDay(now()) !== day || this.deps.active?.() === false) throw new Cancelled();
      if (!commit) return;
      // 只在可能外发的最后一步预占。打开详情、读会话和选择版本时断线仍可恢复。
      if (d.quota?.day !== day) d.quota = { day, ids: [] };
      if (!d.quota.ids.includes(row.id)) d.quota.ids.push(row.id);
      row.uncertain = action;
      row.reason = uncertain;
      row.retryable = false;
      if (action === "greet") row.status = "unknown";
      event(row, now(), action === "greet" ? "准备打招呼，等待平台确认" : "准备发送附件，等待平台确认", undefined, row.attachment);
      this.persist();
      committed = true;
    };
    guard(false);
    let obs: Observation;
    try {
      obs = await browser.send(cleanJob(row), d.account!, action, content, guard);
    } catch (err) {
      if (this.broken) throw err;
      if (err instanceof Cancelled && row.stopped && !committed) return;
      if (!committed || (err instanceof BossBlock && err.code === "content")) {
        // 适配器仅在点击前抛出 content。
        row.uncertain = undefined;
        if (action === "greet" && !row.stopped) {
          row.status = "failed";
          row.retryable = true;
        }
        row.reason = err instanceof BossBlock ? err.message : "操作中断，未发出";
      }
      event(row, now(), row.reason || uncertain);
      this.persist();
      throw err;
    }
    observe(row, obs, now());
    if (obs.failed && !row.contacted && action === "greet") {
      row.status = "failed";
      row.uncertain = undefined;
      row.retryable = !row.stopped;
      row.reason = obs.reason || "平台明确拒绝本次沟通";
      event(row, now(), row.reason);
    } else if (committed && action === "greet" && row.contacted && obs.greeting && !row.stopped && epoch === this.epoch) {
      if (content && content !== obs.greeting) {
        this.persist();
        throw new BossBlock("content");
      }
      if (config.resume && !["sent", "requested"].includes(obs.resume)) row.attachment = config.resume;
    }
    if (!committed && !row.contacted && !row.stopped) row.retryable = true;
    if (row.uncertain) {
      row.reason = obs.reason || uncertain;
      event(row, now(), row.reason);
      this.deps.alert();
    }
    this.persist();
  }

  private async apply(epoch: number) {
    const data = this.data, scan = await this.scan(data.settings!, epoch);
    const known = new Map(data.entries.map(row => [row.id, row]));
    for (const [id, job] of scan.found) {
      if (known.has(id)) continue;
      const eligible = scan.eligible.has(id);
      add(data, job, this.deps.now(), eligible ? "pending" : "baseline", eligible ? "发现符合规则的新岗位" : "首次发现时不符合筛选条件");
    }
    this.persist();
    for (const row of data.entries) {
      if (epoch !== this.epoch || !data.enabled) return;
      if (row.status !== "pending" || row.stopped || row.uncertain || !scan.eligible.has(row.id)
        || !this.hasRoom(row.id, this.deps.now())) continue;
      const job = scan.found.get(row.id)!;
      if (row.company !== job.company || row.title !== job.title || row.city !== job.city || row.salary !== job.salary) {
        this.skip(row, "岗位信息发生变化，已跳过");
        this.persist();
        continue;
      }
      const obs = await this.deps.browser.inspect(cleanJob(row), data.account!);
      observe(row, obs, this.deps.now());
      if (epoch !== this.epoch) { this.persist(); return; }
      if (obs.contact !== "new" || row.contacted || row.stopped || row.status !== "pending") {
        if (!row.contacted && !row.stopped) row.retryable = true;
        this.persist();
        continue;
      }
      await this.send(row, "greet", epoch);
    }
  }

  private async track(allowSend: boolean, epoch: number) {
    const d = this.data;
    for (const row of d.entries) {
      if (epoch !== this.epoch) break;
      if (!row.contacted && !row.uncertain && !["unknown", "failed"].includes(row.status)) continue;
      const obs = await this.deps.browser.inspect(cleanJob(row), d.account!);
      observe(row, obs, this.deps.now());
      if (!row.contacted && obs.contact === "new" && !row.uncertain && !row.imported && !row.stopped) row.retryable = true;
      this.persist();
      if (epoch === this.epoch && allowSend && row.attachment && row.attachment === d.settings!.resume && !row.stopped
        && !row.uncertain && obs.contact === "contacted" && obs.resume === "ready" && row.resume === "ready")
        await this.send(row, "resume", epoch);
    }
  }

  // 独立于角色 Shift 的私密调度，共用 cron 和补跑窗口。两次运行各有自己的持久游标。
  async tick() {
    if (this.busy || this.stopped || this.broken || !this.data.enabled || this.deps.active?.() === false) return;
    this.busy = true;
    const data = this.data, epoch = this.epoch;
    try {
      for (const task of ["track", "apply"] as const) {
        const key = task === "apply" ? "nextApply" : "nextTrack";
        const now = this.deps.now(), due = data[key];
        if (!due || due > now || epoch !== this.epoch || !data.enabled) continue;
        const time = task === "apply" ? data.settings!.applyAt : data.settings!.trackAt;
        data[key] = nextTime(time, now);
        // 长时间休眠后只补最近一轮，过期的旧游标不能掩盖今天刚到期的轮次。
        if (nextTime(time, now - CATCH_UP_WINDOW_MS - 1) > now) {
          data.problem = "已错过执行时间超过 12 小时，跳过本轮";
          this.persist();
          continue;
        }
        data.running = task;
        this.persist();
        if (task === "apply") await this.apply(epoch);
        else await this.track(true, epoch);
        if (epoch === this.epoch) {
          data[task === "apply" ? "lastApply" : "lastTrack"] = this.deps.now();
        }
        delete data.running;
        this.persist();
      }
    } catch (err) {
      delete data.running;
      if (!this.broken && !this.stopped) {
        if (err instanceof Cancelled && epoch !== this.epoch) this.persist();
        else this.pause(err instanceof BossBlock ? err.message : "执行中断，请核对 Chrome 和岗位记录后重新启用");
      }
    } finally {
      this.busy = false;
      this.arm();
    }
  }

  private arm() {
    if (this.timer) clearTimeout(this.timer);
    if (!this.started || this.stopped || this.broken || !this.data.enabled || this.busy) return;
    const due = Math.min(this.data.nextTrack!, this.data.nextApply!);
    this.timer = setTimeout(() => { void this.tick().catch(() => this.deps.alert()); },
      Math.max(0, Math.min(due - this.deps.now(), MAX_TIMER_DELAY_MS)));
    this.timer.unref?.();
  }

  start() { this.started = true; this.arm(); }
  stop(removed = false) {
    this.stopped = true;
    this.epoch++;
    if (this.timer) clearTimeout(this.timer);
    try {
      if (removed && this.data.enabled) this.pause();
    } finally { this.deps.browser.close(); }
  }
}
