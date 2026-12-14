import { KernelSessionService } from "./kernel/sessions/service.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { DATA } from "./util.ts";
const services=new Map<string,KernelSessionService>();
export const SESSION_SERVICE_CACHE_LIMIT = 32;

/** Composition-root factory：会话读写统一经 KernelSessionService 走 Runner，历史 legacy 身份只读投影。 */
export function createSessionService(_taskId: string, roots: string[] = [], dataRoot = DATA): KernelSessionService {
  const key = JSON.stringify([dataRoot, [...roots].sort()]);
  let service = services.get(key);
  if (service) { services.delete(key); services.set(key, service); return service; }
  service = new KernelSessionService(dataRoot, { roots }); services.set(key, service);
  while (services.size > SESSION_SERVICE_CACHE_LIMIT) { const oldest = services.keys().next().value!; services.get(oldest)?.dispose(); services.delete(oldest); }
  return service;
}
export function createNewSessionService(roots: string[] = [], dataRoot = DATA): KernelSessionService {
  return new KernelSessionService(dataRoot, { roots });
}
/** 接管幂等查询：这个 Provider 原生会话（codex rollout / claude session id）是否已被接管过。
 *  repo.bind() 本来就按 nativeRef 去重——只把新 taskId 追加进同一条 Session——所以调用方
 *  若先 mint 了 task 再 adopt，多出来的那张卡就永远指向同一个对话。建卡前先问这一句。 */
export function adoptedSessionFor(providerId:"claude"|"codex"|"codebuddy"|"agy"|"pi",nativeRef:string,dataRoot=DATA){
  try{return new SessionRepository(dataRoot).findByNative(providerId,nativeRef);}catch{return null;}
}
