import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../fs-durable.ts";
import { newRoomId } from "../rooms/store.ts";
import { withRunnerFileLock } from "../runner/durable-journal.ts";
import { HUMAN_VIA } from "../breaker-actions.ts";
import type { NoticeSource } from "../kernel/approval/notices.ts";
import {
  describe, finish, hold, invalidateCandidate, itemView, labels, now, parseModels, parsePlan, queue, sameProject, stepOf, WorkflowError,
  type Attempt, type Item, type Model, type Models, type Outcome, type Project, type ReadPlan, type Template,
} from "./model.ts";
import { master } from "./git.ts";

type State = { version: 1; templates: Template[]; items: Item[]; plans?: (Project & { plan: ReadPlan; deleted?: boolean })[] };
type Binding = { taskId: string; commandId?: string; provider?: string; model?: string };
export type Observation = { binding?: Binding; result?: Outcome };
export type WorkflowDeps = {
  projects(): Project[];
  blocked(): string;
  checkModels(models: Models | Model[]): Promise<void>;
  readHead?(dir: string): Promise<string>;
  start(item: Item, a: Attempt): Promise<Binding | void>;
  poll(item: Item, a: Attempt): Promise<Observation>;
  current(item: Item): boolean;
  publish(item: Item): void;
  dismissed(item: Item): boolean;
  log(error: string): void;
};
const conflict = () => new WorkflowError("需求或模型配置已变化，请刷新后核对");
export const releaseChoices = ["确认上线", "退回修改", "暂缓上线"] as const;

export class Workflows {
  private readonly file: string;
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(private root: string, private deps: WorkflowDeps) {
    this.file = join(root, "workflows.json");
  }

  private read(): State {
    if (!existsSync(this.file)) return { version: 1, templates: [], items: [] };
    const data: State = JSON.parse(readFileSync(this.file, "utf8"));
    if (data?.version !== 1 || !Array.isArray(data.items) || !Array.isArray(data.templates)) throw new Error("工作流记录损坏");
    return data;
  }

  private write(change: (state: State) => Item | undefined) {
    const changed = withRunnerFileLock(join(this.root, ".locks", "workflows"), (check) => {
      const state = this.read();
      const item = change(state);
      if (item) { item.revision++; item.updatedAt = now(); }
      check();
      writeFileAtomic(this.file, JSON.stringify(state) + "\n", { mode: 0o600 });
      return item;
    }, 250);
    if (changed?.roomId) {
      try { this.deps.publish(changed); }
      catch (err) { this.deps.log(describe(err)); }
    }
    return changed;
  }

  private change(x: Item, edit: (item: Item) => void) {
    return this.write(state => {
      const current = state.items.find(row => row.id === x.id);
      if (!current || current.revision !== x.revision) throw conflict();
      edit(current);
      return current;
    })!;
  }

  byId(id: string) { return this.read().items.find(x => x.id === id); }
  active(id: string, roomId: string, taskId: string, commandId: string) {
    const attempt = this.read().items.find(x => x.roomId === roomId && x.status === "running")?.attempts.at(-1);
    return !!taskId && !!commandId && attempt?.id === id && attempt.taskId === taskId && attempt.commandId === commandId;
  }
  snapshot() {
    const state = this.read();
    return {
      ok: true, blocked: this.deps.blocked(),
      projects: this.deps.projects().map(p => {
        const template = state.templates.find(t => sameProject(p, t));
        const plans = state.plans?.filter(t => sameProject(p, t) && !t.deleted).map(t => t.plan) ?? [];
        return { ...p, models: template?.models, revision: template?.revision ?? 0, plans };
      }),
      items: state.items.map(itemView),
    };
  }
  private project(roleId: unknown) {
    const p = this.deps.projects().find(v => v.roleId === roleId);
    if (!p) throw new WorkflowError("项目不支持该工作流，或 Owner、授权目录已变更");
    return p;
  }
  private available() {
    const message = this.deps.blocked();
    if (message) throw new WorkflowError(message);
  }

  // 只接受内部飞书入口生成的来源键。重投不得覆盖手工编辑、恢复丢弃项或再次提交。
  captureLark(roleId: string, id: string, text: string) {
    if (!/^lark-[a-f0-9]{64}$/.test(id) || !text.trim() || text.length > 10000) throw new WorkflowError("飞书草稿格式无效");
    this.write(state => {
      if (state.items.some(i => i.id === id)) return;
      const item: Item = { ...this.project(roleId), id, source: "lark", text: text.trim(), revision: 0, updatedAt: now(),
        status: "draft", attempts: [], rejects: 0 };
      state.items.unshift(item);
      return item;
    });
  }

  async apply(body: Record<string, unknown>) {
    const { action, id, revision, roleId, text, projectRevision } = body;
    if (action === "savePlan" || action === "deletePlan") {
      const plan = action === "savePlan" ? parsePlan(body) : undefined;
      if (plan) await this.deps.checkModels(plan.nodes.map(n => n.model));
      this.write(state => {
        const project = this.project(roleId);
        const plans = state.plans ??= [];
        const old = plans.find(t => t.plan.id === id);
        if (old?.deleted || (old && !sameProject(old, project)) || (old?.plan.revision ?? 0) !== revision) throw conflict();
        if (!plan) {
          if (!old) throw conflict();
          old.deleted = true;
        } else {
          if (plans.some(t => !t.deleted && t !== old && sameProject(t, project) && t.plan.name === plan.name))
            throw new WorkflowError("该项目已有同名模板");
          if (old) old.plan = plan;
          else plans.push({ ...project, plan });
        }
        return undefined;
      });
      return;
    }
    if (action === "configure") {
      const models = parseModels(body.models);
      await this.deps.checkModels(models);
      this.write(state => {
        const project = this.project(roleId);
        const old = state.templates.find(t => sameProject(t, project));
        if ((old?.revision ?? 0) !== revision) throw conflict();
        state.templates = state.templates.filter(t => t.roleId !== roleId);
        state.templates.push({ ...project, models, revision: (old?.revision ?? 0) + 1 });
        return undefined;
      });
      return;
    }
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(id)) throw new WorkflowError("无效需求编号", 400);
    const x = this.byId(id);
    if (action === "draft") {
      if (typeof text !== "string" || !text.trim() || text.length > 10000) throw new WorkflowError("需求须为 1 至 10000 字", 400);
      this.write(state => {
        const old = state.items.find(i => i.id === id);
        if (!old && id.startsWith("lark-")) throw new WorkflowError("保留的来源编号", 400);
        if (old && !sameProject(old, this.project(roleId))) throw conflict();
        if (old?.status === "draft" && old.roleId === roleId && old.text === text.trim()) return undefined;
        if ((old?.revision ?? 0) !== revision || (old && old.status !== "draft")) throw conflict();
        const draft: Item = old ?? { ...this.project(roleId), id, revision: 0, status: "draft", text: "", updatedAt: now(), attempts: [], rejects: 0 };
        Object.assign(draft, this.project(roleId), { text: text.trim() });
        if (!old) state.items.unshift(draft);
        return draft;
      });
      return;
    }
    if (!x) throw conflict();
    if (action === "submit" && x.roomId) return;
    if (revision !== x.revision) throw conflict();
    if (action === "cancel" && ["draft", "blocked", "unknown"].includes(x.status)) {
      this.change(x, i => {
        i.status = "cancelled";
        i.reason = "已取消流程，保留历史执行记录";
        if (i.attempts.some(a => a.op === "preview")) i.reason += "。若旧预览仍占用预发布，可用 own stage --reset --ref <独立分支> 替换";
      });
      return;
    }
    this.available();
    if (!sameProject(this.project(x.roleId), x)) throw conflict();
    if (action === "submit" && x.status === "draft") {
      this.write(state => {
        const item = state.items.find(i => i.id === id);
        if (item?.roomId) return undefined;
        if (!item || item.revision !== revision || item.status !== "draft") throw conflict();
        if (body.planId !== undefined) {
          const t = state.plans?.find(v => !v.deleted && sameProject(x, v) && v.plan.id === body.planId);
          if (!t || t.plan.revision !== projectRevision) throw conflict();
          item.plan = t.plan;
          item.cursor = 0;
          item.templateRevision = t.plan.revision;
        } else {
          const t = state.templates.find(v => sameProject(x, v));
          if (!t) throw new WorkflowError("请先保存七个节点的模型");
          if (t.revision !== projectRevision) throw conflict();
          item.models = t.models;
          item.templateRevision = t.revision;
        }
        item.roomId = newRoomId();
        queue(item, item.plan ? "custom" : "intake");
        return item;
      });
    } else if (action === "retry" && x.status === "blocked" && x.next) {
      const note = body.note ?? "";
      if (typeof note !== "string" || note.length > 2000) throw new WorkflowError("补充说明限 2000 字", 400);
      this.change(x, i => {
        if (note.trim()) i.note = [i.note, note.trim()].filter(Boolean).join("\n").slice(-8000);
        queue(i, i.next!, i.reason);
      });
    } else throw conflict();
  }

  handleReleaseChoice(actionId: string, option: string, via: NoticeSource) {
    if (!HUMAN_VIA.has(via)) throw new WorkflowError("上线放行须本人确认", 403);
    const x = this.read().items.find(i => i.actionId === actionId);
    if (!x || x.status !== "approval" || !x.candidate || !x.target || x.target.devSha !== x.candidate.commit) throw conflict();
    if (option === releaseChoices[0]) {
      this.available();
      if (!sameProject(this.project(x.roleId), x) || !this.deps.current(x)) {
        this.change(x, i => invalidateCandidate(i, "候选版本已变化"));
        throw new WorkflowError("旧批准失效，请重新验证");
      }
      this.change(x, i => {
        i.approved = { actionId, via, sha: x.candidate!.commit, at: now() };
        queue(i, "promote");
      });
      return "已确认该版本，等待生产生效回执";
    }
    if (option === releaseChoices[1]) {
      this.change(x, i => { queue(i, "dev"); hold(i, "已退回研发，请补充修改要求"); });
      return "已退回研发";
    }
    if (option !== releaseChoices[2]) throw conflict();
    this.change(x, i => hold(i, "已暂缓，继续时重新核对候选并生成新放行卡"));
    return "已暂缓上线";
  }

  private async launch(x: Item) {
    const op = x.next!, step = stepOf(op);
    let base = x.base;
    try {
      if (!sameProject(x, this.project(x.roleId))) throw conflict();
      if (x.plan || op === "custom") {
        if (!x.plan?.nodes[x.cursor!] || op !== "custom") throw conflict();
        await this.deps.checkModels(x.plan.nodes.map(n => n.model));
        base ??= await (this.deps.readHead ?? master)(x.dir);
      } else {
        if (!x.models) throw conflict();
        if (op !== "promote") await this.deps.checkModels(x.models);
      }
      if (this.stopped || this.deps.blocked()) return;
      if (["assess", "release", "promote"].includes(op) && (!x.candidate || !this.deps.current(x))) {
        this.change(x, i => invalidateCandidate(i, "候选已过期"));
        return;
      }
      if (op === "promote" && (!x.approved || x.approved.sha !== x.candidate?.commit || x.approved.actionId !== x.actionId)) throw conflict();
    } catch (err) {
      this.change(x, i => hold(i, describe(err)));
      return;
    }

    const reserved = this.change(x, i => {
      i.status = "running";
      if (i.plan) i.base = base;
      i.attempts.push({
        id: crypto.randomUUID(), startedAt: now(), op, step, status: "running",
        summary: op === "verify" ? "运行 ./verify.sh" : op === "preview" ? "仅预发布" : op === "promote" ? "等待生产生效" : labels[step],
        sha: i.plan ? base : i.target?.devSha, branch: i.target?.branch,
        ...(i.plan ? { nodeIndex: i.cursor, summary: i.plan.nodes[i.cursor!].name } : {}),
      });
    });
    try {
      const binding = await this.deps.start(reserved, reserved.attempts.at(-1)!);
      if (binding) this.change(reserved, i => Object.assign(i.attempts.at(-1)!, binding));
    } catch (err) {
      // 已登记就不会自动再次派发。无法确定是否已启动时由 poll 按原身份核对。
      if (err instanceof WorkflowError) this.settle(reserved, { status: "blocked", summary: err.message });
      else this.deps.log(describe(err));
    }
  }

  private settle(x: Item, result: Outcome, binding?: Binding) {
    this.change(x, i => {
      const last = i.attempts.at(-1)!;
      if (binding) Object.assign(last, binding);
      try { finish(i, last, result); }
      catch (err) { last.status = "blocked"; last.summary = describe(err); hold(i, last.summary); }
    });
  }

  async tick() {
    if (this.busy || this.stopped || !existsSync(this.file)) return;
    this.busy = true;
    try {
      const items = this.read().items;
      const occupied = new Set(items.filter(x => x.status === "running" || x.status === "approval" || x.status === "unknown").map(x => x.dir));
      for (const x of items.reverse()) {
        if (this.stopped || this.deps.blocked()) break;
        try {
          if (x.status === "approval") {
            if (this.deps.dismissed(x)) this.change(x, i => hold(i, "已搁置上线，请重新确认"));
            else this.deps.publish(x);
          } else if (x.status === "running") {
            const a = x.attempts.at(-1)!;
            const { binding, result } = await this.deps.poll(x, a);
            if (result && a.op === "release" && result.status === "pass" && !this.deps.current(x)) {
              this.settle(x, { status: "blocked", stale: true, summary: "发布说明生成期间候选版本已变化" }, binding);
            } else if (result) this.settle(x, result, binding);
            else if (binding && (!a.taskId || (!a.commandId && binding.commandId))) this.change(x, i => Object.assign(i.attempts.at(-1)!, binding));
          } else if (x.status === "queued" && !occupied.has(x.dir)) {
            occupied.add(x.dir);
            await this.launch(x);
          }
        } catch (err) { this.deps.log(`${x.id}: ${describe(err)}`); }
      }
    } finally { this.busy = false; }
  }
  start() {
    if (this.timer) return;
    this.stopped = false;
    if (existsSync(this.file) && !this.deps.blocked()) {
      for (const x of this.read().items) {
        if (x.roomId && x.status !== "approval") try { this.deps.publish(x); } catch (err) { this.deps.log(describe(err)); }
      }
    }
    const run = () => void this.tick().catch(e => this.deps.log(describe(e)));
    this.timer = setInterval(run, 3000);
    run();
  }
  stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; }
}
