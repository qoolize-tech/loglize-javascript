// Runs the bundled SDK (dist/loglize.min.js) in real Chrome against a fake ingest.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";

const CHROME = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const bundle = readFileSync(join(__dirname, "../../dist/loglize.min.js"), "utf8");

interface Got {
  url: string;
  items: { header: any; payload: any }[];
}

let ingest: http.Server;
let site: http.Server;
let ingestUrl = "";
let siteUrl = "";
const got: Got[] = [];
const apiHeaders: http.IncomingHttpHeaders[] = [];
let browser: Browser;

const all = (type: string) => got.flatMap((g) => g.items.filter((i) => i.header.type === type).map((i) => i.payload));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await wait(50);
  }
}

function page(init: string, body = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>t</title>
<script src="/loglize.min.js"></script>
<script>Loglize.init(${init});</script></head><body>${body}</body></html>`;
}

before(async () => {
  ingest = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "x-loglize-rate-limits, retry-after");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Headers", "content-type");
      return res.end();
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
      const items = [];
      for (let i = 1; i < lines.length; i += 2) items.push({ header: JSON.parse(lines[i]), payload: JSON.parse(lines[i + 1]) });
      got.push({ url: req.url!, items });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => ingest.listen(0, "127.0.0.1", () => r()));
  ingestUrl = `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`;
  const dsn = `${ingestUrl.replace("http://", "http://browserkey@")}/9`;
  const opts = (extra: string) => `{ dsn: ${JSON.stringify(dsn)}, release: "web@3.1.0", environment: "test", sendClientReports: false${extra} }`;
  const pages: Record<string, string> = {
    "/errors": page(opts(""), `<button id="pay" class="primary" name="pay">Pay</button>
<script>document.getElementById("pay").addEventListener("click", function () { Loglize.setTag("step", "pay"); setTimeout(function () { null.f(); }, 0); });</script>`),
    "/rejection": page(opts(""), `<script>Promise.reject(new TypeError("payment declined"));</script>`),
    "/tracing": page(opts(", tracesSampleRate: 1, tracePropagationTargets: [/127\\.0\\.0\\.1/]"), `<h1>Orders</h1><p>Your recent orders.</p><script>
window.addEventListener("load", function () { fetch("/api/data?x=1").then(function (r) { return r.text(); }); });
</script>`),
    "/spa": page(opts(", tracesSampleRate: 1"), ""),
    "/feedback": page(opts(", integrations: [Loglize.feedbackIntegration({ text: { button: 'Feedback' } })]"), ""),
  };
  site = http.createServer((req, res) => {
    const path = req.url!.split("?")[0];
    if (path === "/loglize.min.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    if (path === "/api/data") {
      apiHeaders.push(req.headers);
      return res.end("{}");
    }
    const html = pages[path] ?? pages[path.replace(/\/orders\/\d+$/, "/spa")];
    if (html) return res.writeHead(200, { "content-type": "text/html" }).end(html);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
});

after(async () => {
  await browser?.close();
  site?.close();
  ingest?.close();
});

async function open(path: string): Promise<Page> {
  const p = await browser.newPage();
  const errors: string[] = [];
  p.on("pageerror", () => undefined);
  p.on("console", (m) => m.type() === "warning" && m.text().includes("[Loglize]") && errors.push(m.text()));
  await p.goto(siteUrl + path);
  return p;
}

describe("browser", () => {
  it("captures uncaught errors with click breadcrumbs, tags and page context", async () => {
    const p = await open("/errors");
    await p.click("#pay");
    const ev = await until(() => all("event").find((e) => /null/.test(e.exception?.values?.at(-1)?.value ?? "")));
    const ex = ev.exception.values.at(-1);
    assert.equal(ex.type, "TypeError");
    assert.equal(ex.mechanism.type, "onerror");
    assert.equal(ex.mechanism.handled, false);
    assert.ok(ex.stacktrace.frames.length > 0);
    assert.equal(ev.tags.step, "pay");
    assert.equal(ev.release, "web@3.1.0");
    assert.equal(ev.platform, "javascript");
    assert.equal(ev.sdk.name, "loglize.javascript.browser");
    assert.match(ev.request.url, /\/errors$/);
    assert.match(ev.request.headers["User-Agent"], /Chrome/);
    assert.equal(ev.contexts.browser.name, "Chrome");
    const click = ev.breadcrumbs.values.find((b: any) => b.category === "ui.click");
    assert.equal(click.message, 'button#pay.primary[name="pay"]');
    const g = got.find((x) => x.items.some((i) => i.payload === ev))!;
    assert.match(g.url, /^\/api\/9\/envelope\/\?loglize_key=browserkey&loglize_version=1&loglize_client=loglize\.javascript\.browser/);
    await p.close();
  });

  it("captures unhandled rejections and marks the session crashed", async () => {
    const p = await open("/rejection");
    const ev = await until(() => all("event").find((e) => e.exception?.values?.at(-1)?.value === "payment declined"));
    assert.equal(ev.exception.values.at(-1).mechanism.type, "onunhandledrejection");
    const sessions = await until(() => {
      const s = all("session").filter((x) => x.attrs.release === "web@3.1.0" && x.status === "crashed");
      return s.length ? s : undefined;
    });
    assert.equal(sessions[0].errors, 1);
    assert.ok(all("session").some((s) => s.init === true && s.status === "ok"));
    await p.close();
  });

  it("traces the page load with Web Vitals and propagates to the API", async () => {
    apiHeaders.length = 0;
    const p = await open("/tracing");
    const tx = await until(() => all("transaction").find((t) => t.contexts?.trace?.op === "pageload" && t.transaction === "/tracing"), 10000);
    const ops = tx.spans.map((s: any) => s.op);
    assert.ok(ops.includes("http.client"), ops.join(", "));
    assert.ok(ops.includes("browser.request"), ops.join(", "));
    const api = tx.spans.find((s: any) => s.op === "http.client");
    assert.equal(api.data["http.response.status_code"], 200);
    assert.equal(apiHeaders.length, 1);
    assert.equal(apiHeaders[0].traceparent, `00-${tx.contexts.trace.trace_id}-${api.span_id}-01`);
    assert.match(String(apiHeaders[0].baggage), /loglize-trace_id=/);
    assert.ok(tx.measurements?.ttfb, JSON.stringify(tx.measurements));
    assert.ok(tx.measurements?.fcp, JSON.stringify(tx.measurements));
    await p.close();
  });

  it("starts a navigation span per route change", async () => {
    const p = await open("/spa");
    await p.evaluate(() => history.pushState({}, "", "/orders/42"));
    const nav = await until(() => all("transaction").find((t) => t.contexts?.trace?.op === "navigation"), 10000);
    assert.equal(nav.transaction, "/orders/:id");
    await p.close();
  });

  it("sends feedback from the widget", async () => {
    const p = await open("/feedback");
    await p.locator("[data-loglize-feedback]").locator("button.btn").click();
    await p.locator("[data-loglize-feedback] textarea").fill("The pay button does nothing");
    await p.locator("[data-loglize-feedback] input[name=email]").fill("buyer@example.test");
    await p.locator("[data-loglize-feedback] button[type=submit]").click();
    const fb = await until(() => all("feedback").find((f) => f.contexts?.feedback?.message === "The pay button does nothing"));
    assert.equal(fb.contexts.feedback.contact_email, "buyer@example.test");
    assert.equal(fb.contexts.feedback.source, "widget");
    assert.match(fb.contexts.feedback.url, /\/feedback$/);
    await p.close();
  });
});
