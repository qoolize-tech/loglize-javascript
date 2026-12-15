import { test } from "node:test";
import * as assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { debugIdFor, inject, run, zip, crc32 } from "../src/index";

async function build(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loglize-cli-"));
  await fs.mkdir(path.join(dir, "assets"));
  await fs.writeFile(path.join(dir, "assets/app.min.js"), '"use strict";\nfunction a(){throw new Error("x")}a();\n//# sourceMappingURL=app.min.js.map\n');
  await fs.writeFile(path.join(dir, "assets/app.min.js.map"), JSON.stringify({ version: 3, sources: ["src/app.ts"], names: [], mappings: "AAAA;AACA" }));
  await fs.writeFile(path.join(dir, "assets/nomap.js"), "console.log(1)\n");
  return dir;
}

test("inject adds the snippet after directives, the debugId comment and the map's id", async () => {
  const dir = await build();
  const files = await inject(dir);
  const js = await fs.readFile(path.join(dir, "assets/app.min.js"), "utf8");
  const id = files.find((f) => f.mapPath)!.debugId;
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const lines = js.split("\n");
  assert.equal(lines[0], '"use strict";');
  assert.match(lines[1]!, /_loglizeDebugIds/);
  assert.ok(js.includes(`//# debugId=${id}\n//# sourceMappingURL=app.min.js.map`));
  const map = JSON.parse(await fs.readFile(path.join(dir, "assets/app.min.js.map"), "utf8"));
  assert.equal(map.debugId, id);
  assert.equal(map.debug_id, id);
  assert.equal(map.mappings, "AAAA;;AACA"); // one empty line group for the inserted snippet
  // running again keeps the id and the file
  await inject(dir);
  assert.equal(await fs.readFile(path.join(dir, "assets/app.min.js"), "utf8"), js);
  // the snippet runs and records the id
  const out = execFileSync(process.execPath, ["-e", `try{require(${JSON.stringify(path.join(dir, "assets/app.min.js"))})}catch(e){};console.log(JSON.stringify(Object.values(globalThis._loglizeDebugIds)))`]).toString();
  assert.deepEqual(JSON.parse(out), [id]);
  assert.equal(debugIdFor("same"), debugIdFor("same"));
});

test("zip is readable by unzip", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loglize-zip-"));
  const z = zip([{ name: "_/_/a.js", data: Buffer.from("hello") }, { name: "manifest.json", data: Buffer.from("{}") }]);
  await fs.writeFile(path.join(dir, "b.zip"), z);
  const list = execFileSync("unzip", ["-l", path.join(dir, "b.zip")]).toString();
  assert.match(list, /_\/_\/a\.js/);
  assert.equal(execFileSync("unzip", ["-p", path.join(dir, "b.zip"), "_/_/a.js"]).toString(), "hello");
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("upload: chunk-upload, release, assemble with missing chunks, then ok", async () => {
  const dir = await build();
  await inject(dir);
  const calls: string[] = [];
  let chunks = 0;
  let assembles = 0;
  let checksum = "";
  const received: Buffer[] = [];
  const server = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (d) => body.push(d));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      const raw = Buffer.concat(body);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/0/organizations/qoolize/chunk-upload/") {
        res.end(JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/chunks/`, chunkSize: 1 << 20, chunksPerRequest: 2, compression: ["gzip"] }));
      } else if (req.url === "/chunks/") {
        chunks++;
        // multipart: find the gzip payload between the part header and the boundary
        const text = raw.toString("latin1");
        const start = text.indexOf("\r\n\r\n") + 4;
        const end = text.lastIndexOf("\r\n--");
        received.push(gunzipSync(raw.subarray(start, end)));
        res.end("{}");
      } else if (req.url === "/api/0/organizations/qoolize/releases/") {
        assert.deepEqual(JSON.parse(raw.toString()), { version: "web@1.2.3", projects: ["doneotp-web"] });
        res.end("{}");
      } else if (req.url === "/api/0/organizations/qoolize/artifactbundle/assemble/") {
        const b = JSON.parse(raw.toString());
        checksum = b.checksum;
        assert.deepEqual(b.projects, ["doneotp-web"]);
        assert.equal(b.version, "web@1.2.3");
        assembles++;
        res.end(JSON.stringify(assembles === 1 ? { state: "not_found", missingChunks: b.chunks } : { state: "ok" }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ detail: "no" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(["sourcemaps", "upload", "--release", "web@1.2.3", dir], {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: { LOGLIZE_URL: `http://127.0.0.1:${port}/`, LOGLIZE_AUTH_TOKEN: "lgz_t", LOGLIZE_ORG: "qoolize", LOGLIZE_PROJECT: "doneotp-web" },
  });
  server.close();
  assert.equal(code, 0, err.join(""));
  assert.match(out.join(""), /uploaded 1 source maps/);
  assert.equal(chunks, 1);
  assert.equal(assembles, 2);
  assert.ok(calls.every((c) => c.endsWith("Bearer lgz_t")));
  const bundle = Buffer.concat(received);
  assert.equal(createHash("sha1").update(bundle).digest("hex"), checksum);
  const tmp = path.join(dir, "bundle.zip");
  await fs.writeFile(tmp, bundle);
  const manifest = JSON.parse(execFileSync("unzip", ["-p", tmp, "manifest.json"]).toString());
  assert.equal(manifest.org, "qoolize");
  assert.equal(manifest.release, "web@1.2.3");
  const entry = manifest.files["_/_/assets/app.min.js"];
  assert.equal(entry.type, "minified_source");
  assert.equal(entry.headers.Sourcemap, "app.min.js.map");
  assert.equal(manifest.files["_/_/assets/app.min.js.map"].type, "source_map");
  assert.equal(manifest.files["_/_/assets/nomap.js"], undefined);
});

test("upload without inject or env fails with a clear message", async () => {
  const dir = await build();
  const err: string[] = [];
  const io = { out: () => {}, err: (s: string) => err.push(s), env: {} };
  assert.equal(await run(["sourcemaps", "upload", dir], io), 2);
  assert.match(err.join(""), /LOGLIZE_URL/);
  const err2: string[] = [];
  const code = await run(["sourcemaps", "upload", dir], {
    out: () => {}, err: (s) => err2.push(s), env: { LOGLIZE_URL: "http://x/", LOGLIZE_AUTH_TOKEN: "t", LOGLIZE_ORG: "o", LOGLIZE_PROJECT: "p" },
  });
  assert.equal(code, 1);
  assert.match(err2.join(""), /run `loglize sourcemaps inject` first/);
});
