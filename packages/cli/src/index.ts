// Loglize CLI: debug ids for JavaScript builds and source map uploads (the same protocol as the Go CLI in
// loglize-platform/tools/cli). No dependencies: zip, crc32 and multipart are written here.
import { createHash } from "node:crypto";
import { promises as fs, existsSync } from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

export const VERSION = "0.1.1";

export interface JsFile {
  path: string;
  /** "" when no map was found */
  mapPath: string;
  /** "" before inject */
  debugId: string;
}

const SOURCE_MAPPING_URL = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=(\S+)[ \t]*$/gm;
const DEBUG_ID_COMMENT = /^[ \t]*\/\/[#@][ \t]*debugId=([0-9a-fA-F-]{36})[ \t]*$/m;
const DIRECTIVE = /^(['"])use [a-z ]+(['"]);?$/;

const isJs = (p: string): boolean => [".js", ".mjs", ".cjs"].includes(path.extname(p).toLowerCase());

/** Finds the built JavaScript files under dir with their source maps and existing debug ids. */
export async function findFiles(dir: string): Promise<JsFile[]> {
  const out: JsFile[] = [];
  async function walk(d: string): Promise<void> {
    const entries = await fs.readdir(d, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") await walk(p);
        continue;
      }
      if (!e.isFile() || !isJs(p)) continue;
      const src = await fs.readFile(p, "utf8");
      const f: JsFile = { path: p, mapPath: "", debugId: "" };
      const id = DEBUG_ID_COMMENT.exec(src);
      if (id) f.debugId = id[1]!.toLowerCase();
      const refs = [...src.matchAll(SOURCE_MAPPING_URL)];
      if (refs.length > 0) {
        const ref = refs[refs.length - 1]![1]!;
        if (!ref.startsWith("data:") && !ref.includes("://")) {
          const candidate = path.join(path.dirname(p), ref.split("?")[0]!);
          if (existsSync(candidate)) f.mapPath = candidate;
        }
      }
      if (!f.mapPath && existsSync(p + ".map")) f.mapPath = p + ".map";
      out.push(f);
    }
  }
  await walk(dir);
  return out;
}

/** A stable UUID-shaped id from the file's content: the same build gets the same id. */
export function debugIdFor(content: Buffer | string): string {
  const b = createHash("sha256").update(content).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function snippet(id: string): string {
  return (
    ';!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:' +
    '"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;' +
    'n&&(e._loglizeDebugIds=e._loglizeDebugIds||{},e._loglizeDebugIds[n]="' + id + '")}catch(e){}}();'
  );
}

function headerLines(lines: string[]): number {
  let n = 0;
  if (lines.length > 0 && lines[0]!.startsWith("#!")) n = 1;
  while (n < lines.length && DIRECTIVE.test(lines[n]!.trim())) n++;
  return n;
}

async function updateMap(mapPath: string, id: string, line: number, dryRun: boolean): Promise<void> {
  const raw = await fs.readFile(mapPath, "utf8");
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`${mapPath}: not a JSON source map: ${(e as Error).message}`);
  }
  if (line < 0 && m.debug_id === id && m.debugId === id) return;
  m.debug_id = id;
  m.debugId = id;
  if (line >= 0) {
    if (typeof m.mappings !== "string") throw new Error(`${mapPath}: no mappings (an indexed source map is not supported)`);
    const groups = m.mappings.split(";");
    groups.splice(Math.min(line, groups.length), 0, "");
    m.mappings = groups.join(";");
  }
  if (!dryRun) await fs.writeFile(mapPath, JSON.stringify(m));
}

/** Adds a debug id to every built file that has a source map (and to the map). Already injected files are kept. */
export async function inject(dir: string, dryRun = false): Promise<JsFile[]> {
  const files = await findFiles(dir);
  for (const f of files) {
    if (!f.mapPath) continue;
    if (f.debugId) {
      await updateMap(f.mapPath, f.debugId, -1, dryRun);
      continue;
    }
    const src = await fs.readFile(f.path, "utf8");
    const id = debugIdFor(src);
    const lines = src.split(/(?<=\n)/);
    const at = headerLines(lines);
    let body = lines.slice(0, at).join("");
    if (at > 0 && !lines[at - 1]!.endsWith("\n")) body += "\n";
    body += snippet(id) + "\n" + lines.slice(at).join("");
    const comment = `//# debugId=${id}\n`;
    const refs = [...body.matchAll(SOURCE_MAPPING_URL)];
    if (refs.length > 0) {
      const last = refs[refs.length - 1]!.index!;
      body = body.slice(0, last) + comment + body.slice(last);
    } else {
      if (!body.endsWith("\n")) body += "\n";
      body += comment;
    }
    if (!dryRun) await fs.writeFile(f.path, body);
    await updateMap(f.mapPath, id, at, dryRun);
    f.debugId = id;
  }
  return files;
}

// zip (stored, no compression: the chunk upload gzips) -------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0, 10); // time/date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, e.data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt32LE(0, 12);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(e.data.length, 20);
    c.writeUInt32LE(e.data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** The artifact bundle: every file with a debug id and a map, plus manifest.json. */
export async function bundle(dir: string, files: JsFile[], org: string, release = "", dist = "", urlPrefix = "~/"): Promise<{ data: Buffer; count: number }> {
  const entries: { name: string; data: Buffer }[] = [];
  const manifestFiles: Record<string, { url: string; type: string; headers: Record<string, string> }> = {};
  let count = 0;
  const add = async (p: string, type: string, headers: Record<string, string>): Promise<void> => {
    const rel = path.relative(dir, p).split(path.sep).join("/");
    const name = "_/_/" + rel;
    entries.push({ name, data: await fs.readFile(p) });
    manifestFiles[name] = { url: urlPrefix.replace(/\/+$/, "") + "/" + rel, type, headers };
  };
  for (const f of files) {
    if (!f.debugId || !f.mapPath) continue;
    const mapRel = path.relative(path.dirname(f.path), f.mapPath).split(path.sep).join("/");
    await add(f.path, "minified_source", { "debug-id": f.debugId, Sourcemap: mapRel });
    await add(f.mapPath, "source_map", { "debug-id": f.debugId });
    count++;
  }
  const manifest: Record<string, unknown> = { org, files: manifestFiles };
  if (release) manifest.release = release;
  if (dist) manifest.dist = dist;
  entries.push({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) });
  return { data: zip(entries), count };
}

// upload ----------------------------------------------------------------------------------------------------

export interface ClientConfig {
  baseUrl: string;
  token: string;
  org: string;
  fetch?: typeof fetch;
}

interface ChunkOptions {
  url: string;
  chunkSize?: number;
  chunksPerRequest?: number;
  maxFileSize?: number;
  compression?: string[];
}

const sha1 = (b: Buffer): string => createHash("sha1").update(b).digest("hex");

export class UploadClient {
  constructor(private readonly c: ClientConfig) {}

  private async request<T>(method: string, p: string, body?: BodyInit, contentType?: string): Promise<T | undefined> {
    const url = /^https?:\/\//.test(p) ? p : this.c.baseUrl.replace(/\/+$/, "") + p;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.c.token}`, "User-Agent": `loglize-cli/${VERSION}` };
    if (contentType) headers["Content-Type"] = contentType;
    const res = await (this.c.fetch ?? fetch)(url, { method, headers, body });
    const text = await res.text();
    if (res.status >= 300) {
      let detail = text.trim();
      try {
        detail = (JSON.parse(text) as { detail?: string }).detail ?? detail;
      } catch {
        /* not JSON */
      }
      throw new Error(`${method} ${p}: ${res.status} ${detail}`);
    }
    return text ? (JSON.parse(text) as T) : undefined;
  }

  async createRelease(project: string, release: string): Promise<void> {
    await this.request("POST", `/api/0/organizations/${encodeURIComponent(this.c.org)}/releases/`, JSON.stringify({ version: release, projects: [project] }), "application/json");
  }

  async upload(data: Buffer, project: string, release = "", dist = ""): Promise<void> {
    const org = encodeURIComponent(this.c.org);
    const opts = (await this.request<ChunkOptions>("GET", `/api/0/organizations/${org}/chunk-upload/`))!;
    const chunkSize = opts.chunkSize && opts.chunkSize > 0 ? opts.chunkSize : 8 << 20;
    const perRequest = opts.chunksPerRequest && opts.chunksPerRequest > 0 ? opts.chunksPerRequest : 4;
    if (opts.maxFileSize && data.length > opts.maxFileSize)
      throw new Error(`the bundle is ${data.length} bytes; the server takes at most ${opts.maxFileSize}: upload fewer files at a time`);
    const gz = (opts.compression ?? []).includes("gzip");
    const chunks = new Map<string, Buffer>();
    const order: string[] = [];
    for (let i = 0; i < data.length; i += chunkSize) {
      const part = data.subarray(i, Math.min(i + chunkSize, data.length));
      const sum = sha1(part);
      chunks.set(sum, part);
      order.push(sum);
    }
    const send = async (list: string[]): Promise<void> => {
      for (let i = 0; i < list.length; i += perRequest) {
        const form = new FormData();
        for (const sum of list.slice(i, i + perRequest)) {
          const payload = gz ? gzipSync(chunks.get(sum)!) : chunks.get(sum)!;
          form.append(gz ? "file_gzip" : "file", new Blob([new Uint8Array(payload)]), sum);
        }
        await this.request("POST", opts.url, form);
      }
    };
    const req: Record<string, unknown> = { checksum: sha1(data), chunks: order, projects: [project] };
    if (release) req.version = release;
    if (dist) req.dist = dist;
    let sent = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const res = (await this.request<{ state: string; missingChunks?: string[]; detail?: string | null }>(
        "POST", `/api/0/organizations/${org}/artifactbundle/assemble/`, JSON.stringify(req), "application/json"))!;
      if (res.state === "ok" || res.state === "created") return;
      if (res.state === "error") throw new Error(`the server refused the bundle: ${res.detail ?? "unknown error"}`);
      if (res.state === "not_found") {
        const missing = res.missingChunks?.length ? res.missingChunks : order;
        if (sent && missing.length === order.length && attempt > 2) throw new Error("the server still misses the chunks after sending them");
        await send(missing);
        sent = true;
        continue;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("the bundle was not assembled in time");
  }
}

// command line ----------------------------------------------------------------------------------------------

export const USAGE = `loglize — upload JavaScript source maps to Loglize

  loglize sourcemaps inject <dir>       add debug ids to built files and their maps
  loglize sourcemaps upload <dir>       upload the maps (inject first)
        --release R    name the release (optional; debug ids are enough)
        --dist D       distribution within the release (optional)
        --url-prefix P where the files are served, for builds without debug ids (default ~/)
  loglize version

Environment: LOGLIZE_URL, LOGLIZE_ORG, LOGLIZE_PROJECT, LOGLIZE_AUTH_TOKEN
`;

function parseFlags(args: string[]): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      flags[k!] = v ?? args[++i] ?? "";
    } else rest.push(a);
  }
  return { flags, rest };
}

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [cmd, sub, ...more] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    io.out(USAGE);
    return 0;
  }
  if (cmd === "version" || cmd === "--version") {
    io.out(`loglize-cli ${VERSION}\n`);
    return 0;
  }
  if (cmd !== "sourcemaps" || (sub !== "inject" && sub !== "upload")) {
    io.err(USAGE);
    return 2;
  }
  const { flags, rest } = parseFlags(more);
  if (rest.length !== 1) {
    io.err(`usage: loglize sourcemaps ${sub} ${sub === "upload" ? "[--release R] [--dist D] [--url-prefix P] " : ""}<dir>\n`);
    return 2;
  }
  const dir = rest[0]!;
  try {
    if (sub === "inject") {
      const files = await inject(dir, flags["dry-run"] !== undefined);
      for (const f of files) if (f.debugId && f.mapPath) io.out(`${f.path} -> ${f.debugId}\n`);
      const withMaps = files.filter((f) => f.mapPath).length;
      io.out(`${files.filter((f) => f.debugId && f.mapPath).length} of ${withMaps} JavaScript files have a debug id and a source map\n`);
      return 0;
    }
    const env = io.env;
    const missing = ["LOGLIZE_URL", "LOGLIZE_AUTH_TOKEN", "LOGLIZE_ORG", "LOGLIZE_PROJECT"].filter((k) => !env[k]);
    if (missing.length) {
      io.err(`error: set ${missing.join(", ")}\n`);
      return 2;
    }
    const files = await findFiles(dir);
    const { data, count } = await bundle(dir, files, env.LOGLIZE_ORG!, flags.release ?? "", flags.dist ?? "", flags["url-prefix"] ?? "~/");
    if (count === 0) {
      io.err("error: no file with a debug id and a source map: run `loglize sourcemaps inject` first\n");
      return 1;
    }
    const client = new UploadClient({ baseUrl: env.LOGLIZE_URL!, token: env.LOGLIZE_AUTH_TOKEN!, org: env.LOGLIZE_ORG!, fetch: io.fetch });
    if (flags.release) await client.createRelease(env.LOGLIZE_PROJECT!, flags.release);
    await client.upload(data, env.LOGLIZE_PROJECT!, flags.release ?? "", flags.dist ?? "");
    io.out(`uploaded ${count} source maps (${data.length} bytes) to ${env.LOGLIZE_ORG}/${env.LOGLIZE_PROJECT}\n`);
    return 0;
  } catch (e) {
    io.err(`error: ${(e as Error).message}\n`);
    return 1;
  }
}
