import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findCodexSessionFresh } from "../../codex-sessions.ts";
import { findAgySessionFresh } from "../../agy-sessions.ts";
import { DevAdoptCapabilityService } from "./dev-adopt-capability.ts";
import { DevSessionCandidateAuthority } from "./dev-candidates.ts";

const roots: string[] = [];
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "ownward-candidate-")); roots.push(dir); return dir; };
process.on("exit", () => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const idle = (path: string) => { const past = new Date(Date.now() - 180_000); utimesSync(path, past, past); };
const claudeFile = (root: string, name = "native") => {
  const cwd = join(root, "repo"); mkdirSync(cwd, { recursive: true });
  const path = join(root, `${name}.jsonl`);
  writeFileSync(path, `${JSON.stringify({type:"user",entrypoint:"cli",cwd,message:{content:"hello"}})}\n${JSON.stringify({type:"summary",summary:"safe title"})}\n`);
  idle(path); return { path, cwd, meta: { id: `project/${name}`, cwd, project: "repo", title: "safe title", firstUser: "hello", mtime: Date.now()-180_000, size: 1, active: false } as any };
};
const codexFile = (root: string, id = "00000000-0000-4000-8000-000000000001") => {
  const cwd=join(root,"repo");mkdirSync(cwd,{recursive:true});const path=join(root,"rollout.jsonl");
  writeFileSync(path,`${JSON.stringify({type:"session_meta",payload:{id,cwd}})}\n${JSON.stringify({type:"event_msg",payload:{type:"user_message",message:"hello"}})}\n`);idle(path);
  return {path,cwd,meta:{kind:"codex",id:`cdx:codex:${id}`,home:"codex",rolloutId:id,cwd,repoUrl:"",project:"repo",title:"hello",firstUser:"hello",mtime:Date.now()-180_000,size:1,active:false} as any};
};

describe("Dev session candidate capability",()=>{
  test("Claude candidate rejects a file that became active and burns the token",()=>{const x=claudeFile(fresh()),a=new DevSessionCandidateAuthority();const token=a.issueClaude(x.meta,x.path);appendFileSync(x.path,JSON.stringify({type:"assistant"})+"\n");expect(()=>a.consume(token)).toThrow(/变化|驱动/);expect(()=>a.consume(token)).toThrow(/已使用/);});
  test("Claude candidate rejects atomic file replacement even with the same content",()=>{const x=claudeFile(fresh()),a=new DevSessionCandidateAuthority(),token=a.issueClaude(x.meta,x.path),replacement=x.path+".new";writeFileSync(replacement,`${JSON.stringify({type:"user",entrypoint:"cli",cwd:x.cwd,message:{content:"hello"}})}\n`);idle(replacement);renameSync(replacement,x.path);expect(()=>a.consume(token)).toThrow(/变化/);});
  test("Codex candidate binds rollout identity/cwd and is single-use without exposing private refs", () => {
    const root = fresh(), x = codexFile(root);
    const authority = new DevSessionCandidateAuthority(undefined, undefined, (id) => findCodexSessionFresh(id, [["codex", root]]));
    const token = authority.issueCodex(x.meta, x.path);
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(token).not.toContain(x.meta.rolloutId);
    expect(authority.consume(token)).toMatchObject({ provider: "codex", nativeId: x.meta.rolloutId, cwd: x.cwd, home: "codex" });
    expect(() => authority.consume(token)).toThrow(/已使用/);
  });

  test("an active Codex resume supersedes the idle rollout at both issuance and consumption", () => {
    const root = fresh(), old = codexFile(root);
    const resolve = (id: string) => findCodexSessionFresh(id, [["codex", root]]);
    const authority = new DevSessionCandidateAuthority(undefined, undefined, resolve);
    const service = new DevAdoptCapabilityService(authority, (id) => {
      const found = resolve(id);
      return found && { provider: "codex", ...found };
    });
    const { adoptToken } = service.issue(old.meta.id);
    const resumed = join(root, "z-resume.jsonl");
    writeFileSync(resumed, `${JSON.stringify({ type: "session_meta", payload: { id: old.meta.rolloutId, cwd: old.cwd } })}\n`);
    expect(resolve(old.meta.id)).toMatchObject({ path: resumed, meta: { active: true } });
    expect(() => service.issue(old.meta.id)).toThrow(/驱动/);
    expect(() => authority.consume(adoptToken)).toThrow(/驱动/);
    expect(() => authority.consume(adoptToken)).toThrow(/已使用/);
  });
  test("short TTL expires and concurrent consumers cannot both take over",()=>{let now=1000;const x=claudeFile(fresh()),expired=new DevSessionCandidateAuthority(10,()=>now),token=expired.issueClaude(x.meta,x.path);now=1011;expect(()=>expired.consume(token)).toThrow(/过期/);const a=new DevSessionCandidateAuthority(),live=a.issueClaude(x.meta,x.path),results=[()=>a.consume(live),()=>a.consume(live)].map(fn=>{try{fn();return"ok"}catch{return"rejected"}});expect(results.sort()).toEqual(["ok","rejected"]);});
  test("a refreshed active snapshot gets a new capability even when file identity is unchanged",()=>{const x=claudeFile(fresh()),a=new DevSessionCandidateAuthority(),old=a.issueClaude({...x.meta,active:true},x.path),next=a.issueClaude({...x.meta,active:false},x.path);expect(next).not.toBe(old);});

  test("Agy candidate binds conversation identity/cwd, is single-use, and rejects stale transcript writes", () => {
    const root = fresh(), cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    const convId = "conv-agy-takeover";
    const logDir = join(root, "brain", convId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const transcript = join(logDir, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "USER_INPUT", created_at: "2026-11-27T08:00:00Z", content: "<USER_REQUEST>\n外部 agy 任务\n</USER_REQUEST>" }) + "\n");
    idle(transcript);
    writeFileSync(join(root, "history.jsonl"), JSON.stringify({ conversationId: convId, workspace: cwd, display: "外部 agy 任务" }) + "\n");

    const resolve = (id: string) => findAgySessionFresh(id, root);
    const authority = new DevSessionCandidateAuthority(undefined, undefined, undefined, resolve);
    const service = new DevAdoptCapabilityService(authority, (id) => {
      const found = resolve(id);
      return found && { provider: "agy", ...found };
    });

    const { adoptToken } = service.issue(`agy:${convId}`);
    expect(adoptToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(adoptToken).not.toContain(convId);
    expect(authority.consume(adoptToken)).toMatchObject({ provider: "agy", nativeId: convId, cwd, project: "repo", title: "外部 agy 任务" });
    expect(() => authority.consume(adoptToken)).toThrow(/已使用/);

    // 签发后文件被改写 → 核销被拒并作废
    const { adoptToken: staleToken } = service.issue(`agy:${convId}`);
    appendFileSync(transcript, JSON.stringify({ type: "PLANNER_RESPONSE", content: "刚写的新内容" }) + "\n");
    expect(() => authority.consume(staleToken)).toThrow(/变化|驱动/);
    expect(() => authority.consume(staleToken)).toThrow(/已使用/);
  });

  test("Antigravity App 只读会话在能力签发和权威签发双层均被明确拒绝接管", () => {
    const appRoot = fresh(), cwd = join(appRoot, "repo");
    mkdirSync(cwd, { recursive: true });
    const convId = "conv-agy-app-ro";
    const logDir = join(appRoot, "brain", convId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const transcript = join(logDir, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-20T08:00:00Z", content: "<USER_REQUEST>\nApp 桌面会话\n</USER_REQUEST>" }) + "\n");
    idle(transcript);

    const resolve = (id: string) => findAgySessionFresh(id, [["app", appRoot]]);
    const authority = new DevSessionCandidateAuthority(undefined, undefined, undefined, resolve);
    const service = new DevAdoptCapabilityService(authority, (id) => {
      const found = resolve(id);
      return found && { provider: "agy", ...found };
    });

    const found = resolve(`agy:app:${convId}`);
    expect(found?.meta.readOnly).toBe(true);
    expect(() => service.issue(`agy:app:${convId}`)).toThrow(/仅支持只读旁观与收割/);
    try {
      service.issue(`agy:app:${convId}`);
    } catch (err: any) {
      expect(err?.code).toBe("DEV_SESSION_ADOPT_UNSUPPORTED");
    }
    expect(() => authority.issueAgy(found!.meta, found!.path)).toThrow(/仅支持只读旁观与收割/);
  });
});
