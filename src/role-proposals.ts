// A proposal is not authority to create a role or start a task. Only the workbench's
// human confirmation route can advance it. The original message and each launch attempt
// remain stable across refresh, duplicate clicks, and daemon restarts.
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AssistantMsg } from "./assistant.ts";
import { dispatchTask, durableLaunchReceipt, loadTasks, type WorkTask } from "./dispatch.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
import { isWithin } from "./path-within.ts";
import type { Scope } from "./paths.ts";
import { projectIdentity, type ProjectIdentity } from "./project-identity.ts";
import { ensureDomainRole, ensureProjectOwner, findProjectOwner, isWithinRoleVault } from "./role-auto.ts";
import { activeVault, listRoles, resolveRole, type Role } from "./roles.ts";
import { appendLedger, isWorkTask, newRequestId, readLedger, ROLE_ACTIVE_LIMIT, serial } from "./agent-mcp.ts";
import { runnerCommandRecord } from "./kernel/sessions/runner-consumer.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { DATA, cfg, ensureDir, expandHome, workbenchUrl } from "./util.ts";

export interface RoleProposalView {
  id: string; kind: "domain" | "owner"; name: string; description: string;
  scope?: Scope; scopes: Scope[]; project?: string; directory?: string; dispatch: boolean;
  status: "pending" | "preparing" | "retry" | "unknown" | "created" | "dispatched" | "dismissed";
  roleId?: string; taskId?: string; msg?: string;
}
type Action = "create" | "create-and-dispatch" | "once" | "dismiss" | "retry";
type Confirmed = { action: "create" | "create-and-dispatch" | "once"; name: string; description: string; scope: Scope; directory?: string };
type Proposal = Omit<RoleProposalView, "scopes" | "project" | "directory"> & {
  version: 1; orgTaskId: string; at: string; repo?: ProjectIdentity; confirmed?: Confirmed; attempt?: string; conflictRoleId?: string;
  request?: { text: string; images?: AssistantMsg["images"]; modelInput: boolean };
};
type Launch = { kind: "not-submitted" } | { kind: "unknown"; taskId?: string } | { kind: "accepted"; task: WorkTask };
export interface RoleProposalDeps {
  root: string; scopes: () => Scope[]; project: (dir: unknown) => ProjectIdentity;
  domainDir: () => string; roles: () => Role[]; resolveRole: typeof resolveRole;
  owner: typeof ensureProjectOwner; domain: typeof ensureDomainRole;
  user: (id: string) => AssistantMsg | undefined; images: (user: AssistantMsg) => ReturnType<typeof import("./assistant.ts").loadAssistantImages>;
  dispatch: typeof dispatchTask; launch: (id: string) => Promise<Launch>; tasks: () => WorkTask[];
}
class ProposalError extends Error { constructor(message: string, readonly roleId?: string) { super(message); } }
const KEY = /^[a-zA-Z0-9-]{1,80}$/;
const MAX_PENDING_MS = 7 * 86400_000;
const store = (root: string) => join(root, "assistant", "role-proposals");
function load(id: string, root: string): Proposal | undefined {
  if (!KEY.test(id)) return;
  let raw: string;
  try { raw = readFileSync(join(store(root), `${id}.json`), "utf8"); }
  catch (e: any) { if (e?.code === "ENOENT") return; throw e; }
  const p = JSON.parse(raw) as Proposal;
  if (p?.version !== 1 || p.id !== id || !KEY.test(p.orgTaskId) || !["domain", "owner"].includes(p.kind) || !["pending", "preparing", "retry", "unknown", "created", "dispatched", "dismissed"].includes(p.status)) throw new Error("角色建议记录损坏");
  return p;
}
function save(p: Proposal, root: string): void {
  ensureDir(store(root));
  writeFileAtomic(join(store(root), `${p.id}.json`), JSON.stringify(p) + "\n", { mode: 0o600 });
}
function view(p: Proposal, scopes = activeVault().scopes): RoleProposalView {
  const scope = p.confirmed?.scope ?? p.scope ?? (scopes.length === 1 ? scopes[0] : undefined);
  const roleId = p.roleId ?? p.conflictRoleId;
  return { id: p.id, kind: p.kind, name: p.confirmed?.name ?? p.name, description: p.confirmed?.description ?? p.description,
    ...(scope !== undefined ? { scope } : {}), scopes: [...scopes], ...(p.repo ? { project: p.repo.label, directory: p.repo.root } : {}),
    dispatch: p.dispatch, status: p.status, ...(roleId ? { roleId } : {}), ...(p.taskId ? { taskId: p.taskId } : {}), ...(p.msg ? { msg: p.msg } : {}) };
}
export function roleProposal(id: string, root = DATA): RoleProposalView | undefined {
  const p = load(id, root);
  return p ? view(p) : undefined;
}
const proposalWrites = new Map<string, Promise<unknown>>();
export function serialRoleProposal<T>(id: string, root: string, work: () => Promise<T>): Promise<T> {
  const key = `${root}\0${id}`, next = (proposalWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  proposalWrites.set(key, next);
  return next.finally(() => { if (proposalWrites.get(key) === next) proposalWrites.delete(key); });
}
const shortError = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/\s+/g, " ").slice(0, 240);
function field(value: unknown, max: number, label: string): string {
  const s = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!s || [...s].length > max) throw new ProposalError(`${label}须为 1–${max} 个字`);
  return s;
}
function canonicalDir(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 4096) return;
  try { const dir = realpathSync(resolve(expandHome(raw.trim()))); return statSync(dir).isDirectory() ? dir : undefined; }
  catch { return; }
}
function grantedDir(raw: unknown): string | undefined {
  const dir = canonicalDir(raw);
  return dir && roots().some((root) => isWithin(root, dir)) ? dir : undefined;
}
function roots(): string[] {
  const all = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
  return all.flatMap((raw: unknown) => canonicalDir(raw) ?? []);
}
function checkedProject(raw: unknown): ProjectIdentity {
  const dir = grantedDir(raw);
  const project = dir && !isWithinRoleVault(dir) ? projectIdentity(dir, { fresh: true }) : null;
  if (!project || !grantedDir(project.root) || isWithinRoleVault(project.root)) throw new ProposalError("没有可用于创建项目角色的已授权 Git 仓库。核对目录，或创建无仓库的领域角色。");
  return project;
}
function domainDirectory(): string {
  const options = [cfg.dispatch?.defaults?.dir, ...roots()];
  for (const option of options) {
    const dir = grantedDir(option);
    if (!dir || isWithinRoleVault(dir)) continue;
    // A missing/failed repo lookup must never send a domain task into another project's checkout.
    const r = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"], { stdout: "ignore", stderr: "pipe", timeout: 3500, env: { ...process.env, LC_ALL: "C" } });
    if (r.exitCode === 128 && r.stderr.toString().includes("not a git repository")) return dir;
  }
  throw new ProposalError("没有已授权的非仓库工作目录。请先设置派发默认目录，再重试。");
}
export async function inspectRoleProposalLaunch(root: string, id: string): Promise<Launch> {
  // The task registry is durable and written before any Runner submission. Don't infer a
  // negative receipt from loadTasks(), which deliberately returns a cached good snapshot on I/O failure.
  let tasks: WorkTask[];
  try { tasks = JSON.parse(readFileSync(join(root, "tasks.json"), "utf8")); }
  catch (e: any) { if (e?.code === "ENOENT") return { kind: "not-submitted" }; throw e; }
  if (!Array.isArray(tasks)) throw new Error("任务登记损坏，暂不能确认派发");
  const task = tasks.find((x) => x.mainRequestId === id);
  if (!task) return { kind: "not-submitted" };
  const unknown = { kind: "unknown", taskId: task.id } as const;
  const mid = `dispatch:${task.id}`;
  const commands = new SessionRunnerBridgeStore(root).list().filter((c) => c.taskId === task.id && c.clientMutationId === mid);
  const receipt = await durableLaunchReceipt(root, task.id);
  if (receipt && commands.some((c) => c.commandId === receipt.commandId && c.runId === receipt.runId)) return { kind: "accepted", task };
  // A journaled identity without dispatch evidence is still in doubt.
  if (commands.some((c) => runnerCommandRecord(root, c))) return unknown;
  // An affirmative IPC acknowledgement is also copied into the task registry. An
  // uncertain task, or an outstanding bridge or queue entry, cannot be retried.
  if (task.launchState === "accepted" && !task.uncertain && task.commandId && commands.some((c) => c.commandId === task.commandId && !c.errorCode)) return { kind: "accepted", task };
  const session = new SessionRepository(root).getByTaskId(task.id);
  const queued = session && new SessionInputQueueStore(root).list(session.id).some((i) => i.clientMutationId === mid);
  if (receipt || task.uncertain || task.launchState === "accepted" || queued || commands.some((c) => !c.terminal || !c.errorCode || c.cursor > 0)) return unknown;
  return { kind: "not-submitted" };
}
async function realDeps(root: string): Promise<RoleProposalDeps> {
  const { assistantUserMsg, loadAssistantImages } = await import("./assistant.ts");
  return { root, scopes: () => activeVault().scopes, project: checkedProject, domainDir: domainDirectory, roles: () => listRoles({ includeArchived: true }), resolveRole,
    owner: ensureProjectOwner, domain: ensureDomainRole, user: (id) => assistantUserMsg(id, root), images: (m) => loadAssistantImages(m, root), dispatch: dispatchTask, launch: (id) => inspectRoleProposalLaunch(root, id), tasks: loadTasks };
}

export function registerRoleProposal(user: AssistantMsg, orgTaskId: string, args: Record<string, unknown>, root = DATA,
  validateProject = checkedProject, scopes = activeVault().scopes, messages: AssistantMsg[] = [user]): RoleProposalView {
  if (user.role !== "user" || !KEY.test(user.id) || !KEY.test(orgTaskId)) throw new ProposalError("没有可关联的原始用户消息");
  const previous = load(user.id, root);
  if (previous) return view(previous, scopes);
  if (args.kind !== "domain" && args.kind !== "owner") throw new ProposalError("kind 只能是 domain 或 owner");
  if (typeof args.dispatch !== "boolean") throw new ProposalError("请说清是开任务还是只建角色：dispatch 为布尔值");
  const repo = args.kind === "owner" ? validateProject(args.project_dir) : undefined;
  const scope = repo?.scope ?? (scopes.includes(args.scope as Scope) ? args.scope as Scope : undefined);
  if (repo && !scopes.includes(repo.scope)) throw new ProposalError("仓库归属不在当前角色范围内");
  if (messages[0]?.id !== user.id || messages.some((m) => m.role !== "user" || !KEY.test(m.id))) throw new ProposalError("用户澄清链不完整，不能交办");
  // 用最初消息作幂等身份，但冻结全部补充，避免建角色后丢掉用户较晚提出的限制。
  const request: NonNullable<Proposal["request"]> = {
    text: messages.length === 1 ? user.text : `${user.text}\n\n【用户后续补充（按时间顺序，较晚的限制优先）】\n${messages.slice(1).map((m, i) => `${i + 1}. ${m.text}`).join("\n\n")}`,
    images: messages.flatMap((m) => m.images ?? []), modelInput: messages.some((m) => Boolean(m.answers)),
  };
  const p: Proposal = { version: 1, id: user.id, orgTaskId, at: new Date().toISOString(), kind: args.kind, request,
    ...(repo ? { repo } : {}), ...(scope !== undefined ? { scope } : {}), name: field(args.name, 30, "名称"), description: field(args.description, 200, "职责"), dispatch: args.dispatch, status: "pending" };
  save(p, root);
  return view(p, scopes);
}

function checkedDir(p: Proposal, c: Confirmed, d: RoleProposalDeps): string | undefined {
  if (p.repo) {
    const now = d.project(p.repo.root);
    if (now.root !== p.repo.root || now.scope !== p.repo.scope || now.label !== p.repo.label || now.scope !== c.scope) throw new ProposalError("项目身份或归属已变，不能执行旧建议。请重新找角色。");
    return now.root;
  }
  if (c.action === "create") return;
  const dir = d.domainDir();
  if (c.directory && c.directory !== dir) throw new ProposalError("默认派发目录已变，请重新找角色再交办");
  return dir;
}
const nameKey = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const roleResult = (r: ReturnType<typeof ensureDomainRole>): Role => {
  if (r.ok === false) throw new ProposalError(r.msg);
  return r.role;
};
function checkedRole(p: Proposal, c: Confirmed, d: RoleProposalDeps): Role {
  if (p.repo) {
    const id = d.project(p.repo.root), found = findProjectOwner(id, d.roles());
    if (found.active?.conflict) throw new ProposalError("对应的项目角色有冲突，请先处理角色设置", found.active.id);
    if (!found.active && found.archived) throw new ProposalError("对应的项目角色已归档，请先从角色页恢复", found.archived.id);
    return found.active ?? roleResult(d.owner(id, c));
  }
  const slug = `rp-${new Bun.CryptoHasher("sha256").update(p.id).digest("hex").slice(0, 20)}`;
  const current = d.roles().filter((r) => r.scope === c.scope && nameKey(r.name) === nameKey(c.name));
  const other = current.find((r) => r.primaryProject !== `domain-${slug}`);
  if (other) throw new ProposalError(other.status === "archived" ? "同名角色已归档，请先从角色页恢复" : "已有同名角色，先查看其职责或换个名称", other.id);
  return roleResult(d.domain({ name: c.name, description: c.description, scope: c.scope, slug }, p.id));
}
function proposalUser(p: Proposal, user: AssistantMsg): AssistantMsg {
  return p.request ? { ...user, text: p.request.text, images: p.request.images } : user;
}
function syncLedger(p: Proposal, task: WorkTask, user: AssistantMsg, root: string): void {
  user = proposalUser(p, user);
  const id = p.attempt;
  if (!id) return;
  const prior = readLedger(root).find((r) => r.id === id);
  const at = new Date().toISOString();
  if (!prior) appendLedger({ ev: "requested", id, roleId: task.roleId ?? "", mainTaskId: p.orgTaskId, kind: "start", text: user.text, userMsgId: user.id, at }, root);
  if (prior?.taskId !== task.id) appendLedger({ ev: "task", id, taskId: task.id, mutationId: `dispatch:${task.id}`, at }, root);
}
async function reconcile(p: Proposal, d: RoleProposalDeps): Promise<Proposal["status"]> {
  if (!p.attempt || !["preparing", "unknown"].includes(p.status)) return p.status;
  const before = p.status;
  const beforeTask = p.taskId;
  let launch: Launch;
  try { launch = await d.launch(p.attempt); }
  catch { launch = { kind: "unknown" }; }
  if (launch.kind === "accepted") {
    p.status = "dispatched"; p.taskId = launch.task.id; p.msg = "已交办";
  } else if (launch.kind === "not-submitted") {
    p.status = "retry"; delete p.taskId;
    p.msg = p.roleId ? "角色已创建，事项未派出。可以只重试交办。" : "事项未派出，可以重试。";
  } else {
    p.status = "unknown"; p.msg = "尚不能确认是否派出。系统会继续核对，不会重复派发。";
    if (launch.taskId) p.taskId = launch.taskId;
  }
  if (p.status !== before || p.taskId !== beforeTask) save(p, d.root);
  return p.status;
}
function syncAccepted(p: Proposal, d: RoleProposalDeps): void {
  if (p.status !== "dispatched" || !p.taskId || !p.attempt) return;
  const task = d.tasks().find((task) => task.id === p.taskId && task.mainRequestId === p.attempt);
  const user = d.user(p.id);
  if (task && user) syncLedger(p, task, user, d.root);
}

export interface RoleProposalConfirmation { ok: boolean; msg: string; proposal?: RoleProposalView }

export async function confirmRoleProposal(body: Record<string, unknown>, injected?: RoleProposalDeps): Promise<RoleProposalConfirmation> {
  const d = injected ?? await realDeps(DATA);
  const id = typeof body.id === "string" ? body.id : "";
  const action = body.action as Action;
  if (!KEY.test(id) || !["create", "create-and-dispatch", "once", "dismiss", "retry"].includes(action)) return { ok: false, msg: "缺少有效的角色建议或确认动作" };
  return serialRoleProposal(id, d.root, async () => {
    const p = load(id, d.root);
    if (!p) return { ok: false, msg: "找不到这条角色建议" };
    const finish = (ok: boolean, msg?: string) => ({ ok, msg: msg ?? p.msg ?? "", proposal: view(p, d.scopes()) });
    const update = () => save(p, d.root);
    if (p.status === "dismissed") return finish(action === "dismiss", "这条建议已关闭");
    // A failed creation with no launch receipt can resume its reserved role after restart.
    if (p.attempt && ["preparing", "unknown"].includes(p.status)) await reconcile(p, d);
    if (p.status === "unknown") return finish(false);
    if (action === "dismiss") {
      if (p.status === "created" || p.status === "dispatched") return finish(false, "这条建议已处理");
      p.status = "dismissed"; p.msg = p.roleId ? "不再交办，已创建的角色保留" : "已关闭角色建议"; update();
      return finish(true);
    }
    try {
      const original = d.user(id);
      if (!original || original.role !== "user") throw new ProposalError("原始消息已不在，不能创建或交办");
      const user = proposalUser(p, original);
      if (!p.confirmed && Date.now() - Date.parse(p.at) > MAX_PENDING_MS) throw new ProposalError("角色建议已过期，请重新找角色");
      let c = p.confirmed;
      if (action === "retry") {
        if (!c) throw new ProposalError("请先确认这条建议");
        if (p.status === "created" || p.status === "dispatched") { syncAccepted(p, d); return finish(true); }
        if (p.status !== "retry" && p.status !== "preparing") return finish(false);
      } else {
        if (!p.dispatch && action !== "create") throw new ProposalError("这条建议不支持该动作");
        const scopes = d.scopes();
        const scope = (body.scope ?? p.scope ?? (scopes.length === 1 ? scopes[0] : undefined)) as Scope;
        if (!scopes.includes(scope) || (p.repo && p.repo.scope !== scope)) throw new ProposalError("请确认有效的工作／私人归属");
        const edited = { action, scope, name: action === "once" ? p.name : field(body.name ?? p.name, 30, "名称"), description: action === "once" ? p.description : field(body.description ?? p.description, 200, "职责") } satisfies Confirmed;
        if (c) {
          if (edited.action !== c.action || edited.scope !== c.scope || edited.name !== c.name || edited.description !== c.description) throw new ProposalError("这条建议已有不同的确认内容");
          if (p.status === "dispatched" || p.status === "created") { syncAccepted(p, d); return finish(true); }
          if (p.status === "retry") return finish(false);
        } else {
          c = { ...edited, directory: checkedDir(p, edited, d) };
          if (action !== "once") {
            // Preflight conflicts before freezing edited inputs. User can still correct a name or restore a role.
            if (p.repo) {
              const found = findProjectOwner(d.project(p.repo.root), d.roles());
              if (found.active?.conflict || (!found.active && found.archived)) throw new ProposalError(found.active ? "项目角色有冲突，请先处理" : "项目角色已归档，请先恢复", (found.active ?? found.archived)?.id);
            } else {
              const other = d.roles().find((r) => r.scope === scope && nameKey(r.name) === nameKey(c!.name));
              if (other) throw new ProposalError(other.status === "archived" ? "同名角色已归档，请先从角色页恢复" : "已有同名角色，先查看其职责或换个名称", other.id);
            }
          }
          p.confirmed = c; p.status = "preparing"; delete p.conflictRoleId; delete p.msg; update();
        }
      }
      if (!c || !d.scopes().includes(c.scope)) throw new ProposalError("角色归属已改变，建议不能继续执行");
      // Validate original payload before any creation. Never silently drop an attachment.
      const images = c.action === "create" ? [] : d.images(user);
      checkedDir(p, c, d);
      if (c.action !== "once" && !p.roleId) { p.roleId = checkedRole(p, c, d).id; delete p.conflictRoleId; update(); }
      if (c.action === "create") { p.status = "created"; p.msg = "角色已创建"; update(); return finish(true); }
      const roleId = p.roleId;
      return await (roleId ? serial(roleId, launch) : launch());
      async function launch() {
        if (!c || !p) throw new Error("确认内容已不在");
        const dir = checkedDir(p, c, d);
        if (roleId) {
          const current = d.resolveRole(roleId);
          if (current.ok === false || current.role.scope !== c.scope || current.role.status !== "active" || current.role.conflict) throw new ProposalError("角色不再可用，未交办", roleId);
          // A no-repo role must not gain an implicit repo redirect after the user confirmed it.
          if (!p!.repo && current.role.dirs.length) throw new ProposalError("角色的工作目录已改变，请重新确认", roleId);
          if (d.tasks().filter((t) => t.roleId === roleId && isWorkTask(t) && t.status === "running").length >= ROLE_ACTIVE_LIMIT) throw new ProposalError("这个角色在办事项已到上限，稍后重试", roleId);
        }
        p!.attempt = newRequestId(); p!.status = "preparing"; delete p!.msg; update();
        try {
          const task = await d.dispatch({ dir, prompt: user!.text, images, role: roleId ?? "none", mainRequestId: p!.attempt, modelInput: p!.request?.modelInput ?? false, permission: "safe", ordinary: true, isolateNonGit: !p!.repo, ...(c.action === "once" ? { confirmedScope: c.scope } : {}) });
          p!.status = "dispatched"; p!.taskId = task.id; p!.msg = "已交办"; update();
          syncLedger(p!, task, user!, d.root);
        } catch (e) {
          if (p!.status === "dispatched") return finish(true); // the report ledger can be rebuilt on the next sweep
          if (await reconcile(p!, d) === "retry") { p!.msg += ` ${shortError(e)}`; update(); }
          syncAccepted(p!, d);
        }
        return finish(p!.status === "dispatched");
      }
    } catch (e) {
      // Replay with different operands must not overwrite the receipt of a completed operation.
      if (p.status === "created" || p.status === "dispatched") return finish(false, shortError(e));
      if (e instanceof ProposalError && e.roleId && !p.roleId) p.conflictRoleId = e.roleId;
      if (p.status === "preparing" && p.confirmed) p.status = "retry";
      p.msg = shortError(e); update(); return finish(false);
    }
  });
}

export function roleProposalText(card: RoleProposalView): string {
  if (card.status === "pending") return `角色建议：${card.name}。${card.description}\n\n请在[工作台](${workbenchUrl("/?tab=work")})确认${card.dispatch ? "是否创建角色并交办" : "是否创建角色"}。`;
  return `${card.name}：${card.msg || "正在确认处理结果"}`;
}
export async function sweepRoleProposals(root: string, nowMs: number): Promise<{ proposal: RoleProposalView; at: string }[]> {
  let names: string[];
  try { names = readdirSync(store(root)); } catch (e: any) { if (e?.code === "ENOENT") return []; throw e; }
  const d = await realDeps(root), out: { proposal: RoleProposalView; at: string }[] = [];
  for (const file of names) {
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -5), row = load(id, root);
    if (!row || (!row.confirmed && nowMs - Date.parse(row.at) > MAX_PENDING_MS)) continue;
    await serialRoleProposal(id, root, async () => {
      const p = load(id, root);
      if (!p) return;
      if (p.attempt && (p.status === "preparing" || p.status === "unknown")) await reconcile(p, d);
      if (p.confirmed && p.status === "preparing" && !p.attempt) { p.status = "retry"; p.msg = "确认已保存，可以继续处理"; save(p, root); }
      if (root === DATA) syncAccepted(p, d);
      out.push({ proposal: view(p, d.scopes()), at: p.at });
    });
  }
  return out;
}
