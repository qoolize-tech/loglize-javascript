import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import * as Loglize from "../src/index.js";

interface Received {
  headers: http.IncomingHttpHeaders;
  items: { header: Record<string, unknown>; payload: any }[];
  envHeader: Record<string, any>;
}

/** A fake ingest that parses text envelopes. */
function fakeIngest(): Promise<{ url: string; got: Received[]; server: http.Server }> {
  const got: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const lines = body.toString("utf8").split("\n").filter(Boolean);
      const envHeader = JSON.parse(lines[0]);
      const items = [];
      for (let i = 1; i < lines.length; i += 2) items.push({ header: JSON.parse(lines[i]), payload: JSON.parse(lines[i + 1]) });
      got.push({ headers: req.headers, items, envHeader });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got, server })));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const all = (got: Received[], type: string) => got.flatMap((g) => g.items.filter((i) => i.header.type === type).map((i) => i.payload));

let ingest: Awaited<ReturnType<typeof fakeIngest>>;
let app: http.Server;
let downstream: http.Server;
let appUrl = "";
let downstreamUrl = "";
const downstreamHeaders: http.IncomingHttpHeaders[] = [];

before(async () => {
  ingest = await fakeIngest();
  Loglize.init({
    dsn: `${ingest.url.replace("http://", "http://testkey@")}/7`,
    release: "api@2.0.0",
    environment: "test",
    tracesSampleRate: 1,
    enableLogs: true,
    sendClientReports: false,
  });
  downstream = http.createServer((req, res) => {
    downstreamHeaders.push(req.headers);
    res.end("ok");
  });
  await new Promise<void>((r) => downstream.listen(0, "127.0.0.1", () => r()));
  downstreamUrl = `http://127.0.0.1:${(downstream.address() as AddressInfo).port}`;

  app = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    Loglize.setTag("tenant", url.searchParams.get("tenant") ?? "none");
    if (url.pathname.startsWith("/orders/")) {
      (req as any).route = { path: "/orders/:id" };
      (req as any).baseUrl = "";
      await new Promise<void>((done) => http.get(`${downstreamUrl}/inventory`, (r) => { r.resume(); r.on("end", done); }));
      await fetch(`${downstreamUrl}/price`).then((r) => r.text());
      Loglize.logger.info("order viewed", { "order.id": url.pathname.split("/")[2] });
      res.end("order");
      return;
    }
    if (url.pathname === "/boom") {
      await wait(Number(url.searchParams.get("delay") ?? 0));
      Loglize.captureException(new Error(`boom for ${url.searchParams.get("tenant")}`));
      res.statusCode = 500;
      res.end("err");
      return;
    }
    res.end("ok");
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

after(async () => {
  await Loglize.close(2000);
  app.close();
  downstream.close();
  ingest.server.close();
});

describe("node", () => {
  it("sends errors with the Loglize auth header", async () => {
    Loglize.captureException(new Error("direct"));
    await Loglize.flush(2000);
    const g = ingest.got.find((x) => x.items.some((i) => i.payload.exception?.values?.[0]?.value === "direct"))!;
    assert.match(String(g.headers["x-loglize-auth"]), /^Loglize key=testkey, version=1, client=loglize\.javascript\.node\/\d+\.\d+\.\d+$/);
    const ev = g.items[0].payload;
    assert.equal(ev.platform, "node");
    assert.equal(ev.release, "api@2.0.0");
    assert.equal(ev.environment, "test");
    assert.equal(ev.contexts.runtime.name, "node");
    const top = ev.exception.values[0].stacktrace.frames.at(-1);
    assert.equal(top.in_app, true);
    assert.match(top.context_line, /new Error\("direct"\)/);
  });

  it("isolates concurrent requests and continues incoming traces", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    await Promise.all([
      fetch(`${appUrl}/boom?tenant=a&delay=40`, { headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } }),
      fetch(`${appUrl}/boom?tenant=b&delay=5`),
    ]);
    await Loglize.flush(2000);
    const events = all(ingest.got, "event").filter((e) => /^boom for/.test(e.exception?.values?.[0]?.value));
    const a = events.find((e) => e.exception.values[0].value === "boom for a");
    const b = events.find((e) => e.exception.values[0].value === "boom for b");
    assert.equal(a.tags.tenant, "a");
    assert.equal(b.tags.tenant, "b");
    assert.equal(a.contexts.trace.trace_id, traceId);
    assert.notEqual(b.contexts.trace.trace_id, traceId);
    assert.equal(a.request.method, "GET");
    assert.match(a.request.url, /\/boom$/);
    assert.equal(a.request.query_string, "tenant=a&delay=40");
    assert.equal(a.transaction, "GET /boom");
    const txs = all(ingest.got, "transaction").filter((t) => t.transaction === "GET /boom");
    const ta = txs.find((t) => t.contexts.trace.trace_id === traceId);
    assert.ok(ta, "transaction continues the incoming trace");
    assert.equal(ta.contexts.trace.parent_span_id, "00f067aa0ba902b7");
    assert.equal(ta.contexts.trace.status, "internal_error");
    assert.equal(ta.contexts.trace.data["http.response.status_code"], 500);
    assert.equal(a.contexts.trace.span_id, ta.contexts.trace.span_id);
  });

  it("names transactions by route, adds client spans and propagates headers", async () => {
    downstreamHeaders.length = 0;
    await fetch(`${appUrl}/orders/42`).then((r) => r.text());
    await Loglize.flush(2000);
    const tx = all(ingest.got, "transaction").find((t) => t.transaction === "GET /orders/:id");
    assert.ok(tx, "named after the route: " + all(ingest.got, "transaction").map((t) => t.transaction).join(", "));
    const ops = tx.spans.map((s: any) => `${s.op} ${s.description}`);
    assert.ok(ops.some((o: string) => o.startsWith("http.client GET http://127.0.0.1") && o.endsWith("/inventory")), ops.join(", "));
    assert.ok(ops.some((o: string) => o.endsWith("/price")), ops.join(", "));
    assert.equal(downstreamHeaders.length, 2);
    for (const h of downstreamHeaders) {
      assert.match(String(h.traceparent), new RegExp(`^00-${tx.contexts.trace.trace_id}-[0-9a-f]{16}-01$`));
      assert.match(String(h.baggage), /loglize-trace_id=/);
    }
    const logs = all(ingest.got, "log").flatMap((c) => c.items);
    const line = logs.find((l: any) => l.body === "order viewed");
    assert.equal(line.trace_id, tx.contexts.trace.trace_id);
    assert.deepEqual(line.attributes["order.id"], { value: "42", type: "string" });
  });

  it("does not trace health checks", async () => {
    const before = all(ingest.got, "transaction").length;
    await fetch(`${appUrl}/healthz`).then((r) => r.text());
    await Loglize.flush(2000);
    assert.equal(all(ingest.got, "transaction").filter((t) => t.transaction === "GET /healthz").length, 0);
    assert.ok(all(ingest.got, "transaction").length >= before);
  });

  it("sends request sessions per minute", async () => {
    await Loglize.flush(2000);
    const agg = all(ingest.got, "sessions");
    assert.ok(agg.length >= 1);
    const sum = agg.flatMap((a: any) => a.aggregates).reduce((n: any, a: any) => ({ exited: n.exited + (a.exited ?? 0), errored: n.errored + (a.errored ?? 0) }), { exited: 0, errored: 0 });
    assert.ok(sum.errored >= 2, JSON.stringify(agg));
    assert.ok(sum.exited >= 1, JSON.stringify(agg));
    assert.equal(agg[0].attrs.release, "api@2.0.0");
  });

  it("captures an uncaught exception and exits with 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loglize-"));
    const script = join(dir, "crash.js");
    const sdk = join(__dirname, "../src/index.js");
    writeFileSync(
      script,
      `const L = require(${JSON.stringify(sdk)});
L.init({ dsn: ${JSON.stringify(`${ingest.url.replace("http://", "http://testkey@")}/7`)}, sendClientReports: false });
setTimeout(() => { throw new RangeError("crash in timer"); }, 10);`,
    );
    const r = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [script]);
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stderr }));
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /crash in timer/);
    const ev = all(ingest.got, "event").find((e) => e.exception?.values?.[0]?.value === "crash in timer");
    assert.ok(ev, "event received before exit");
    assert.equal(ev.exception.values[0].mechanism.type, "onuncaughtexception");
    assert.equal(ev.exception.values[0].mechanism.handled, false);
  });

  it("runs check-ins around jobs", async () => {
    await Loglize.withMonitor("hourly-sync", async () => wait(5));
    await Loglize.flush(2000);
    const cs = all(ingest.got, "check_in").filter((c) => c.monitor_slug === "hourly-sync");
    assert.deepEqual(cs.map((c) => c.status), ["in_progress", "ok"]);
    assert.equal(cs[0].environment, "test");
  });
});
