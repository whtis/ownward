import { modeBitsClear, ownedByCurrentUser } from "../posix-owner.ts";
import { capabilityMatches, readRunnerCapability, runnerPaths } from "./capability.ts";
import { encodeRunnerFrame, RunnerFrameDecoder, RUNNER_API_VERSION, type RunnerEnvelope, type RunnerRequestKind } from "./protocol.ts";
import { lstatSync } from "fs";

export class RunnerRequestUncertainError extends Error { readonly code = "RUNNER_REQUEST_OUTCOME_UNKNOWN"; constructor(message: string) { super(`${message}；这不代表命令已取消，请重连后 query-command`); } }
class RunnerRequestNotSentError extends Error {
  readonly code = "RUNNER_REQUEST_NOT_SENT";
  constructor() { super("Runner 连接关闭时请求尚未写出"); }
}
type Pending = { mayHaveWritten: boolean; resolve: (value: RunnerEnvelope) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
/** 调用方可在自己的同步临界区内发起第一次写入。写入 0 字节时，下次 drain 仍须重新过闸。 */
export type RunnerWriteGuard = (write: () => number) => number;
type OutgoingFrame = { bytes: Uint8Array; requestId: string; guard?: RunnerWriteGuard };

export class RunnerClient {
  private socket?: Bun.Socket<RunnerClient>;
  private connecting?: Promise<void>;
  private decoder = new RunnerFrameDecoder();
  private readonly pending = new Map<string, Pending>();
  private readonly outgoing: OutgoingFrame[] = [];
  private outgoingOffset = 0;
  private readonly capability: string;
  onPush?: (message: RunnerEnvelope) => void;
  constructor(readonly dataRoot: string, private readonly defaultTimeoutMs = 5_000) { this.capability = readRunnerCapability(dataRoot); }
  async connect(): Promise<void> {
    if (this.socket) return; if (this.connecting) return this.connecting;
    this.preflightSocket();
    this.connecting = new Promise<void>(async (resolve, reject) => {
      try {
        const client = this;
        await Bun.connect<RunnerClient>({ unix: runnerPaths(this.dataRoot).socket, data: this, socket: {
          binaryType: "buffer", open(socket) { client.socket = socket; client.decoder = new RunnerFrameDecoder(); resolve(); },
          data(socket, bytes) {
            if (socket !== client.socket) return;
            let frames: RunnerEnvelope[];
            try { frames = client.decoder.push(bytes); }
            catch (error) { client.disconnectWith(new RunnerRequestUncertainError(error instanceof Error ? error.message : "Runner frame 非法")); return; }
            for (const frame of frames) client.receive(frame);
          },
          drain(socket) { if (socket === client.socket) client.flush(); },
          close(socket) { if (socket === client.socket) client.disconnected(); },
          end(socket) { if (socket === client.socket) client.disconnected(); },
          error(socket, error) { if (socket === client.socket) client.disconnectWith(new RunnerRequestUncertainError(error.message)); },
          connectError(_socket, error) { reject(error); },
        }});
      } catch (error) { reject(error); }
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  async request(kind: RunnerRequestKind, body: Record<string, unknown>, timeoutMs = this.defaultTimeoutMs, guard?: RunnerWriteGuard): Promise<RunnerEnvelope> {
    await this.connect(); const requestId = `req-${crypto.randomUUID()}`;
    const envelope: RunnerEnvelope = { runnerApiVersion: RUNNER_API_VERSION, envelope: "request", requestId, capability: this.capability, kind, body };
    const bytes = encodeRunnerFrame(envelope);
    return new Promise<RunnerEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => this.disconnectWith(new RunnerRequestUncertainError(`Runner 请求 ${requestId} 超时`)), timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, mayHaveWritten: false });
      this.outgoing.push({ bytes, requestId, guard });
      this.flush();
    });
  }
  queryCommand(commandId: string, timeoutMs = this.defaultTimeoutMs, page: { afterSequence?: number; limit?: number } = {}) { return this.request("query-command", { commandId, ...page }, timeoutMs); }
  readHistory(input: { providerId: string; nativeRef: string; providerHome?: string; cwd?: string }, timeoutMs = this.defaultTimeoutMs) { return this.request("read-history", input, timeoutMs); }
  releaseSession(input: { sessionId: string; providerId: string }, timeoutMs = this.defaultTimeoutMs) { return this.request("release-session", input, timeoutMs); }
  close(): void { this.socket?.close(); this.disconnected(); }
  private receive(frame: RunnerEnvelope): void {
    if (!capabilityMatches(this.capability, frame.capability)) { this.disconnectWith(new RunnerRequestUncertainError("Runner 响应 capability 不匹配")); return; }
    if (frame.envelope === "push") { this.onPush?.(frame); return; }
    const pending = this.pending.get(frame.requestId); if (!pending) return;
    clearTimeout(pending.timer); this.pending.delete(frame.requestId);
    if (frame.kind === "error") pending.reject(Object.assign(new Error(String(frame.body.message || "Runner error")), { code: frame.body.code })); else pending.resolve(frame);
  }
  private flush(): void {
    const socket = this.socket;
    if (!socket) return;
    while (this.outgoing.length) {
      const { bytes, requestId, guard } = this.outgoing[0]!;
      const offset = this.outgoingOffset;
      const pending = this.pending.get(requestId)!;
      let written: number;
      const write = () => {
        // 先按未知处理，只有确定从头写入且返回 0 才能判定没送出。抛异常时没有这个保证。
        pending.mayHaveWritten = true;
        const n = socket.write(bytes, offset, bytes.byteLength - offset);
        if (n === 0 && offset === 0) pending.mayHaveWritten = false;
        return n;
      };
      try {
        // 从连接建立到轮到这一帧、或 socket 恢复可写，可能跨越多次授权变更。
        written = offset === 0 && guard ? guard(write) : write();
      } catch (error) {
        // 尚未进入 socket.write 的拒绝只影响本帧。部分帧不能撤回或跳过，否则下一帧也会错位。
        if (pending.mayHaveWritten) {
          this.disconnectWith(new RunnerRequestUncertainError(error instanceof Error ? error.message : "Runner 写入失败"));
          return;
        }
        this.outgoing.shift();
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error("Runner 写入前校验失败"));
        continue;
      }
      if (written < 0) { socket.close(); return; }
      if (written === 0) return;
      this.outgoingOffset += written;
      if (this.outgoingOffset < bytes.byteLength) return;
      this.outgoing.shift();
      this.outgoingOffset = 0;
    }
  }
  private preflightSocket(): void {
    const paths = runnerPaths(this.dataRoot);
    // Windows：Bun 把 unix socket 映射成命名管道，paths.socket 上不存在任何文件实体，
    // lstat 会 ENOENT，isSocket/uid/mode 三项都无从校验。归属由管道名（Runner 私有
    // data 目录）+ 连接后的 capability 握手保证，这里只确认目录在。
    if (process.platform === "win32") {
      if (!lstatSync(paths.dir).isDirectory()) throw new Error("Runner socket 目录非法");
      return;
    }
    const directory = lstatSync(paths.dir), socket = lstatSync(paths.socket);
    if (!directory.isDirectory() || !ownedByCurrentUser(directory) || !modeBitsClear(directory, 0o077)) throw new Error("Runner socket 目录权限或所有权非法");
    if (!socket.isSocket() || !ownedByCurrentUser(socket) || !modeBitsClear(socket, 0o077)) throw new Error("Runner socket 类型、权限或所有权非法");
  }
  private disconnectWith(error: Error): void { const socket = this.socket; this.socket = undefined; this.outgoing.length = 0; this.outgoingOffset = 0; socket?.close(); this.failPending(error); }
  private disconnected(): void { this.socket = undefined; this.outgoing.length = 0; this.outgoingOffset = 0; this.failPending(new RunnerRequestUncertainError("Runner 连接断开")); }
  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(pending.mayHaveWritten ? error : new RunnerRequestNotSentError());
    }
    this.pending.clear();
  }
}
