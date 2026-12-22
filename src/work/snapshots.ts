import type { WorkItemsPayload } from "../work-items.ts";

export interface WorkVersion { instanceId: string; revision: number }
type Projection = Omit<WorkItemsPayload, keyof WorkVersion | "generatedAt">;
type Snapshot = WorkItemsPayload & WorkVersion;

/** 同一个 daemon 的 REST、SSE 及增量共用这一个序列。按投影开始顺序编号，
 *  慢的旧投影即使晚完成也不能倒写缓存或增量历史。缓存命中和并发共享沿用原版本。 */
export class WorkSnapshots {
  private readonly instanceId = crypto.randomUUID();
  private revision = 0;
  private lastTimestamp = 0;
  private invalidThrough = 0;
  private cached?: { at: number; value: Snapshot };
  private inflight?: Promise<Snapshot>;

  constructor(
    private readonly project: (now: number) => Promise<Projection>,
    private readonly remember: (snapshot: Snapshot) => void,
    private readonly now = () => Date.now(),
  ) {}

  invalidate(): void {
    this.invalidThrough = this.revision;
    this.cached = undefined;
    this.inflight = undefined;
  }

  async read({ fresh = false, maxAgeMs = 1_000 } = {}): Promise<Snapshot> {
    if (!fresh) {
      if (this.cached && performance.now() - this.cached.at < maxAgeMs) return this.cached.value;
      if (this.inflight) return this.inflight;
    }
    const now = this.now(), revision = ++this.revision;
    // 旧版 ?since 仍使用 ISO 毫秒游标。相同毫秒或系统校时不能让两份投影共用一个游标。
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    const generatedAt = new Date(this.lastTimestamp).toISOString();
    const run = this.project(now).then((projection) => {
      if (revision <= this.invalidThrough) return this.read();
      if (this.cached && revision < this.cached.value.revision) return this.cached.value;
      const value = { ...projection, instanceId: this.instanceId, revision, generatedAt };
      this.remember(value);
      this.cached = { at: performance.now(), value };
      return value;
    }).finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }
}
