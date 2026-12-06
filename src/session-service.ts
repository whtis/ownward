import { KernelSessionService } from "./kernel/sessions/service.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { DATA } from "./util.ts";
const services=new Map<string,KernelSessionService>();
export const SESSION_SERVICE_CACHE_LIMIT = 32;

/** Composition-root factory: legacy 身份一律只读走 Runner 投影；批 1 硬切后不再有 off/canary 分叉。 */
function effectiveSessionPolicy(taskId:string,dataRoot=DATA):{mode:"off"|"runner";taskIds:string[]}{
  return {mode:"runner",taskIds:[]};
}
export function effectiveSessionMode(taskId:string,dataRoot=DATA){return effectiveSessionPolicy(taskId,dataRoot).mode;}
export function createSessionService(taskId: string, roots: string[] = [], dataRoot = DATA): KernelSessionService {
  const {mode,taskIds}=effectiveSessionPolicy(taskId,dataRoot);
  const key=JSON.stringify([dataRoot,mode,[...roots].sort(),[...taskIds].sort()]);let service=services.get(key);
  if(service){services.delete(key);services.set(key,service);return service;}
  service=new KernelSessionService(dataRoot,{mode,roots,taskIds});services.set(key,service);
  while(services.size>SESSION_SERVICE_CACHE_LIMIT){const oldest=services.keys().next().value!;services.get(oldest)?.dispose();services.delete(oldest);}
  return service;
}
/** Canary 只约束存量身份；全新任务在硬切后始终由 Runner 创建。 */
export function createNewSessionService(roots: string[] = [], dataRoot = DATA): KernelSessionService {
  return new KernelSessionService(dataRoot, { mode: "runner", roots, taskIds: [] });
}
/** 接管幂等查询：这个 Provider 原生会话（codex rollout / claude session id）是否已被接管过。
 *  repo.bind() 本来就按 nativeRef 去重——只把新 taskId 追加进同一条 Session——所以调用方
 *  若先 mint 了 task 再 adopt，多出来的那张卡就永远指向同一个对话。建卡前先问这一句。 */
export function adoptedSessionFor(providerId:"claude"|"codex"|"codebuddy"|"agy"|"pi",nativeRef:string,dataRoot=DATA){
  try{return new SessionRepository(dataRoot).findByNative(providerId,nativeRef);}catch{return null;}
}
/** 老链路已移除（批 1）：不再有任何 legacy 审批状态机需要 sweep，也不再 import 待删模块；
 *  保留函数名与导出，供 daemon.ts 与契约测试引用（死分支，恒 false）。 */
export async function sweepLegacyApprovalsIfPresent(dataRoot=DATA):Promise<boolean>{return false;}
