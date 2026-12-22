// 单人实例的永久资料库。实例 ID 与可轮换的登录令牌分离，客户端没有指定归属或磁盘路径的接口。
// 同一 daemon 的分块写入在读完请求体后同步完成；完整目录原子改名之前，列表和读取均看不到它。
import {
  closeSync, constants, createReadStream, fstatSync, ftruncateSync, lstatSync, mkdirSync,
  openSync, read, readFileSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs";
import { fsyncSync } from "./fs-durable.ts";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { sniffImage } from "./image-input.ts";

const BASE = "/api/library/files";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SIZE = 1024 ** 3, CHUNK = 4 * 1024 ** 2;
const PRIVATE = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: PRIVATE });
const fail = (status: number, msg: string) => json({ ok: false, msg }, status);
const missing = () => fail(404, "文件不存在");
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const regular = (path: string) => {
  const s = stat(path);
  return s?.isFile() && s.nlink === 1 ? s : null;
};
const validName = (s: string) => typeof s === "string" && s.trim() && s !== "." && s !== ".."
  && !/[\/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s) && Buffer.byteLength(s) <= 255;

interface Entry { id: string; name: string; size: number; createdAt: number; preview: string }
function ownerId(root: string) {
  const key = join(root, "owner");
  if (!stat(key)) {
    if (readdirSync(root).some(name => UUID.test(name.split(".")[0]))) throw new Error("missing owner");
    writeFileSync(key, crypto.randomUUID(), { mode: 0o600, flag: "wx" });
  }
  if (!regular(key)) throw new Error("invalid owner");
  const id = readFileSync(key, "utf8");
  if (!UUID.test(id)) throw new Error("invalid owner");
  return id;
}

// 不信任上传者的 Content-Type 或文件扩展名。文本、SVG、文档等仅允许下载。
function mediaType(header: Buffer, name: string) {
  const image = sniffImage(header);
  if (image) return image;
  const h = header.toString("latin1");
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WAVE") return "audio/wav";
  if (h.startsWith("fLaC")) return "audio/flac";
  if (h.startsWith("OggS")) return "audio/ogg";
  if (h.startsWith("ID3") || (header[0] === 255 && (header[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (h.startsWith("\x1a\x45\xdf\xa3") && h.includes("webm")) return /\.weba$/i.test(name) ? "audio/webm" : "video/webm";
  if (h.slice(4, 8) === "ftyp") {
    if (/^(heic|heix|hevc|hevx)/.test(h.slice(8))) return "image/heic";
    if (/^(mif1|msf1)/.test(h.slice(8))) return "image/heif";
    if (h.slice(8, 12) === "qt  ") return "video/quicktime";
    if (/^(avif|avis)/.test(h.slice(8))) return "image/avif";
    if (/^(M4A |M4B )/.test(h.slice(8)) || /\.m4a$/i.test(name)) return "audio/mp4";
    if (/^(isom|iso\d|mp4[12]|M4V |avc1|3gp)/.test(h.slice(8))) return "video/mp4";
  }
  return "";
}

function entry(dir: string, id: string, owner: string, complete: boolean, match?: Entry): Entry | null {
  const meta = join(dir, "meta.json");
  if (!stat(dir)?.isDirectory() || !regular(meta)) return null;
  let m;
  try { m = JSON.parse(readFileSync(meta, "utf8")); } catch { return null; }
  if (m?.owner !== owner || m.id !== id || !validName(m.name) || !Number.isSafeInteger(m.createdAt)
    || !Number.isSafeInteger(m.size) || m.size < 0 || m.size > MAX_SIZE) return null;
  // macOS 选择器与会话路径可能给出同一文件名的不同 Unicode 规范形式，保留原记录的写法。
  if (match && (m.size !== match.size || m.name.normalize() !== match.name.normalize())) return null;
  const data = join(dir, "content");
  const s = regular(data);
  if (!s || (complete && s.size !== m.size)) return null;
  const header = Buffer.alloc(Math.min(s.size, 64));
  const fd = openSync(data, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
  return { id, name: m.name, size: m.size, createdAt: m.createdAt, preview: mediaType(header, m.name) };
}

const readAsync = promisify(read);
// 只比较同归属、完整、同名同大小的候选。即使 1 GiB 也只保留两个小缓冲，异步读取让出事件循环。
async function equalContent(left: number, right: number, size: number) {
  const a = Buffer.allocUnsafe(Math.min(size, 512 * 1024)), b = Buffer.allocUnsafe(a.length);
  for (let pos = 0; pos < size; pos += a.length) {
    const n = Math.min(a.length, size - pos);
    for (const [fd, buf] of [[left, a], [right, b]] as const) {
      for (let offset = 0; offset < n;) {
        const { bytesRead } = await readAsync(fd, buf, offset, n - offset, pos + offset);
        if (!bytesRead) throw new Error("short read");
        offset += bytesRead;
      }
    }
    if (!a.subarray(0, n).equals(b.subarray(0, n))) return false;
  }
  return true;
}

// 跨异步读重新确认同一普通文件，防止比较过程中原件被替换或改写。
function unchanged(path: string, before: ReturnType<typeof fstatSync>) {
  const now = regular(path);
  return now && now.dev === before.dev && now.ino === before.ino && now.size === before.size
    && now.ctimeMs === before.ctimeMs && now.mtimeMs === before.mtimeMs;
}

async function duplicateOf(root: string, owner: string, record: Entry, source: number) {
  for (const id of readdirSync(root)) {
    if (!UUID.test(id)) continue;
    const dir = join(root, id);
    if (!entry(dir, id, owner, true, record)) continue;
    const path = join(dir, "content");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = fstatSync(fd);
      if (!await equalContent(source, fd, record.size)) continue;
      const current = entry(dir, id, owner, true, record);
      if (current && unchanged(path, before)) return current;
    } finally { closeSync(fd); }
  }
  return null;
}

// 仅去重提交会在写完到改名之间让出事件循环。期间保护该分块目录，并串行化同名文件的最终提交。
const checking = new Set<string>();
const commits = new Map<string, Promise<void>>();

async function upload(req: Request, url: URL, root: string, owner: string, id: string) {
  const sizeStr = req.headers.get("x-file-size") ?? "";
  const start = url.searchParams.get("offset") ?? "";
  const length = req.headers.get("content-length") ?? "";
  if (![sizeStr, start, length].every(s => /^\d+$/.test(s)) || req.headers.get("content-type") !== "application/octet-stream")
    return fail(400, "分块参数不正确");
  const size = Number(sizeStr), offset = Number(start), n = Number(length);
  if (size > MAX_SIZE) return fail(413, "单个文件不能超过 1 GiB");
  if (n > CHUNK || offset + n > size || (!n && size)) return fail(400, "分块大小不正确");
  let name: string;
  try { name = decodeURIComponent(req.headers.get("x-file-name") ?? ""); } catch { return fail(400, "文件名编码错误"); }
  if (!validName(name)) return fail(400, "文件名无效或过长，请重命名后上传");
  const bytes = Buffer.from(await req.arrayBuffer());
  if (bytes.length !== n) return fail(400, "分块传输不完整");

  const dest = join(root, id);
  if (checking.has(dest)) return fail(409, "文件正在存入资料库，请稍后重试");
  const final = offset + n === size, dedupe = final && url.searchParams.get("dedupe") === "1";
  const key = join(root, name.normalize());
  if (dedupe) checking.add(dest);
  const gate = dedupe ? Promise.withResolvers<void>() : null;
  try {
    if (final) {
      while (commits.has(key)) await commits.get(key);
      if (gate) commits.set(key, gate.promise);
    }
    return await writeChunk(root, owner, id, name, size, offset, bytes, dedupe);
  } finally {
    if (gate) {
      checking.delete(dest);
      commits.delete(key);
      gate.resolve();
    }
  }
}

async function writeChunk(root: string, owner: string, id: string, name: string, size: number, offset: number, bytes: Buffer, dedupe: boolean) {
  const dest = join(root, id), n = bytes.length;
  const done = !!stat(dest);
  const dir = done ? dest : dest + ".part";
  const data = join(dir, "content");
  if (!stat(dir)) {
    if (offset !== 0) return fail(409, "上传记录已失效，请从头重试");
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ owner, id, name, size, createdAt: Date.now() }), { mode: 0o600, flag: "wx" });
      writeFileSync(data, "", { mode: 0o600, flag: "wx" });
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }
  const record = entry(dir, id, owner, done);
  if (!record) return missing();
  const conflict = () => fail(409, "分块与已有文件不一致，请重新选择文件");
  if (record.name !== name || record.size !== size) return conflict();
  const fd = openSync(data, (done ? constants.O_RDONLY : constants.O_RDWR) | (constants.O_NOFOLLOW ?? 0));
  let duplicate: Entry | null = null;
  try {
    const current = fstatSync(fd).size;
    if (current < offset || current > size) return conflict();
    // 响应丢失时客户端会重发。已存字节必须一致，绝不覆盖已提交原件。
    const existing = Math.min(n, current - offset);
    if (existing) {
      const prev = Buffer.alloc(existing);
      if (readSync(fd, prev, 0, existing, offset) !== existing || !prev.equals(bytes.subarray(0, existing))) return conflict();
    }
    if (existing < n) {
      try {
        if (writeSync(fd, bytes, existing, n - existing, current) !== n - existing) throw new Error("short write");
      } catch (e) { ftruncateSync(fd, current); throw e; }
    }
    if (offset + n < size) return json({ ok: true, offset: offset + n });
    if (!done) fsyncSync(fd);
    if (!done && dedupe) {
      const before = fstatSync(fd);
      duplicate = await duplicateOf(root, owner, record, fd);
      if (!entry(dir, id, owner, true, record) || !unchanged(data, before) || stat(dest)
        || ownerId(root) !== owner) return conflict();
    }
  } finally { closeSync(fd); }
  if (duplicate) {
    rmSync(dir, { recursive: true });
    return json({ ok: true, offset: size, file: duplicate, duplicate: true });
  }
  if (!done) renameSync(dir, dest);
  return json({ ok: true, offset: size, file: entry(dest, id, owner, true) });
}

function serve(req: Request, dir: string, file: Entry, preview: boolean) {
  if (preview && !file.preview) return fail(415, "此格式请下载后查看");
  const escaped = encodeURIComponent(file.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
  const headers = new Headers({
    ...PRIVATE, "Accept-Ranges": "bytes", "Content-Type": preview ? file.preview : "application/octet-stream",
    "Content-Disposition": (preview ? "inline" : "attachment") + "; filename*=UTF-8''" + escaped,
    "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff",
  });
  let start = 0, end = file.size - 1;
  const range = req.headers.get("range");
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m?.[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(end, Number(m[2]));
    } else if (m?.[2]) start = Math.max(0, file.size - Number(m[2]));
    else start = file.size;
    if (start > end) {
      headers.set("Content-Range", "bytes */" + file.size);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
  }
  headers.set("Content-Length", String(end - start + 1));
  const body = req.method === "HEAD" || !file.size ? null : Readable.toWeb(createReadStream(join(dir, "content"), {
    start, end, fd: openSync(join(dir, "content"), constants.O_RDONLY | constants.O_NOFOLLOW),
  }));
  return new Response(body, { status: range ? 206 : 200, headers });
}

export async function routeLibraryFiles(req: Request, url: URL, dataRoot: string) {
  try {
    const root = join(dataRoot, "library-files");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!stat(root)?.isDirectory()) throw new Error("invalid root");
    const owner = ownerId(root);
    const read = req.method === "GET" || req.method === "HEAD";
    if (url.pathname === BASE && req.method === "GET") {
      const files: Entry[] = [];
      for (const id of readdirSync(root)) {
        const dir = join(root, id);
        if (id.endsWith(".part") && UUID.test(id.slice(0, -5)) && stat(dir)?.isDirectory()) {
          if (!checking.has(dir.slice(0, -5)) && (regular(join(dir, "content"))?.mtimeMs ?? Date.now()) < Date.now() - 86400000
            && entry(dir, id.slice(0, -5), owner, false))
            rmSync(dir, { recursive: true, force: true });
        } else if (UUID.test(id)) {
          const file = entry(dir, id, owner, true);
          if (file) files.push(file);
        }
      }
      return json({ ok: true, files: files.sort((a, b) => b.createdAt - a.createdAt) });
    }
    const [id, action, extra] = url.pathname.slice(BASE.length + 1).split("/");
    if (!UUID.test(id) || extra !== undefined) return missing();
    if (req.method === "POST" && action === undefined) return await upload(req, url, root, owner, id);
    if (read && (action === "download" || action === "preview")) {
      const dir = join(root, id);
      const file = entry(dir, id, owner, true);
      return file ? serve(req, dir, file, action === "preview") : missing();
    }
    return missing();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOSPC") return fail(507, "服务器磁盘空间不足");
    return fail(500, "资料库存取失败，请检查磁盘与目录权限");
  }
}
