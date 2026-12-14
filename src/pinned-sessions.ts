// 会话置顶：长期要用的对话 pin 在任务列顶部，daemon 重启不丢。
// 存的是引用（kind+ref）+ 一份元信息快照（项目/标题/目录），这样即使被 pin 的旁观会话
// 已滑出最近窗口、或任务被清，置顶行仍能显示、导航、取消。
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { fsyncSync } from "./fs-durable.ts";
import { join } from "path";
import { DATA, ensureDir } from "./util.ts";

export type PinnedKind = "task" | "cc" | "room";

export interface PinnedSession {
  kind: PinnedKind;      // task=ownward 引擎/terminal 任务；cc=旁观的 CC/codex/agy 会话；room=多角色协作室
  ref: string;           // task id、cc session id 或 room id
  project?: string;
  title?: string;
  cwd?: string;
  pinnedAt: number;      // epoch ms，置顶区按此倒序
}

const caches = new Map<string, PinnedSession[]>();
const fileOf = (root = DATA) => join(root, "pinned-sessions.json");
const canonicalRef=(kind:string,ref:string)=>kind==="cc"?(ref.split("/").filter(Boolean).at(-1)??ref):ref;

function load(root = DATA): PinnedSession[] {
  const file = fileOf(root);
  let cache = caches.get(file);
  if (!cache) {
    if (!existsSync(file)) {
      cache = [];
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        throw new Error(`pinned-sessions.json 损坏 (${file}): ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!Array.isArray(parsed)) {
        throw new Error(`pinned-sessions.json 结构非法 (${file}): 顶层必须是数组`);
      }
      cache = parsed.filter((raw: any) => raw && typeof raw.ref === "string" && raw.ref);
    }
    caches.set(file, cache);
  }
  return cache;
}

function save(root = DATA) {
  const file = fileOf(root);
  const cache = caches.get(file) ?? [];
  ensureDir(root);
  const tmp=`${file}.${process.pid}.${crypto.randomUUID()}.tmp`;try{writeFileSync(tmp,JSON.stringify(cache,null,2),{mode:0o600});const fd=openSync(tmp,"r");try{fsyncSync(fd);}finally{closeSync(fd);}renameSync(tmp,file);}finally{rmSync(tmp,{force:true});}
}

export function listPinned(root = DATA): PinnedSession[] {
  const deduped=new Map<string,PinnedSession>();for(const raw of load(root)){const key=`${raw.kind}:${canonicalRef(raw.kind,raw.ref)}`,prior=deduped.get(key);if(!prior||raw.pinnedAt>prior.pinnedAt)deduped.set(key,{...raw});}return [...deduped.values()].sort((a, b) => b.pinnedAt - a.pinnedAt);
}

/** 置顶（按 kind:ref 去重 upsert，刷新元信息快照与时间） */
export function pinSession(p: Omit<PinnedSession, "pinnedAt">, root = DATA): void {
  if (!p.ref) return;
  const canonical=canonicalRef(p.kind,p.ref);
  const store = load(root);
  const i = store.findIndex((x) => x.kind === p.kind && canonicalRef(x.kind,x.ref) === canonical);
  const entry: PinnedSession = { ...p, ref:i>=0?store[i].ref:p.ref, pinnedAt: i >= 0 ? store[i].pinnedAt : Date.now() };
  if (i >= 0) store[i] = entry; else store.push(entry);
  caches.set(fileOf(root), store);
  save(root);
}

export function unpinSession(kind: string, ref: string, root = DATA): void {
  ref=canonicalRef(kind,ref);
  const store = load(root);
  const next = store.filter((x) => !(x.kind === kind && canonicalRef(x.kind,x.ref) === ref));
  if (next.length !== store.length) { caches.set(fileOf(root), next); save(root); }
}
