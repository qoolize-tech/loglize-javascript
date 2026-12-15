import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import * as L from "../src/index.js";
import type { ClientOptions, Envelope, Transport } from "../src/index.js";

/** A transport that keeps envelopes. */
function memoryTransport(store: Envelope[]): ClientOptions["transport"] {
  return (): Transport => ({
    send(env) {
      store.push(env);
      return Promise.resolve({ statusCode: 200 });
    },
    flush: () => Promise.resolve(true),
  });
}

function init(extra: Partial<ClientOptions> = {}): Envelope[] {
  const store: Envelope[] = [];
  L.getCarrier().globalScope.clear();
  L.setAsyncContextStrategy(undefined);
  L.initAndBind(L.Client, { dsn: "https://pubkey@ingest.example.test/42", release: "web@1.0.0", transport: memoryTransport(store), sendClientReports: false, ...extra });
  return store;
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const items = (store: Envelope[], type: string) => store.flatMap((e) => e[1].filter((i) => i[0].type === type).map((i) => i[1] as L.Event));

afterEach(() => L.getClient()?.close());

describe("dsn", () => {
  it("parses and builds endpoints", () => {
    const d = L.parseDsn("https://abc@loglize-ingest.qonnecthub.com/42")!;
    assert.equal(d.publicKey, "abc");
    assert.equal(d.projectId, "42");
    assert.equal(L.envelopeEndpoint(d), "https://loglize-ingest.qonnecthub.com/api/42/envelope/");
    assert.equal(L.authHeader(d, "loglize.javascript.node/0.1.0"), "Loglize key=abc, version=1, client=loglize.javascript.node/0.1.0");
    const p = L.parseDsn("http://k@localhost:8080/sub/path/7")!;
    assert.equal(L.ingestBase(p), "http://localhost:8080/sub/path");
    assert.equal(L.parseDsn("not a dsn"), undefined);
    assert.equal(L.parseDsn("https://host/1"), undefined);
  });
});

describe("stack traces", () => {
  it("parses V8, oldest frame first", () => {
    const frames = L.parseStack(`TypeError: x is undefined
    at pay (/app/src/checkout.js:12:7)
    at async Router.handle (/app/node_modules/express/lib/router.js:5:3)
    at new Order (file:///app/src/order.mjs:3:9)
    at /app/src/index.js:40:1
    at node:internal/process/task_queues:105:5`);
    assert.deepEqual(frames.map((f) => [f.function, f.filename, f.lineno, f.in_app]), [
      ["?", "node:internal/process/task_queues", 105, false],
      ["?", "/app/src/index.js", 40, true],
      ["Order", "/app/src/order.mjs", 3, true],
      ["Router.handle", "/app/node_modules/express/lib/router.js", 5, false],
      ["pay", "/app/src/checkout.js", 12, true],
    ]);
  });
  it("parses Firefox and Safari", () => {
    const ff = L.parseStack(`pay@https://web.example.test/assets/app.js:1:200
@https://web.example.test/assets/app.js:1:50`);
    assert.deepEqual(ff.map((f) => [f.function, f.lineno, f.colno]), [["?", 1, 50], ["pay", 1, 200]]);
    const sf = L.parseStack(`pay@https://web.example.test/a.js:2:3
forEach@[native code]
global code@https://web.example.test/a.js:9:1`);
    assert.equal(sf.length, 3);
    assert.equal(sf[1].filename, "[native code]");
    assert.equal(sf[1].in_app, false);
  });
});

describe("events", () => {
  it("links the cause chain, innermost cause first", () => {
    const root = new Error("db down");
    const err = new Error("checkout failed", { cause: root });
    const ex = L.exceptionsFromError(err, { type: "generic", handled: true });
    assert.equal(ex.length, 2);
    assert.equal(ex[0].value, "db down");
    assert.equal(ex[0].mechanism?.parent_id, 0);
    assert.equal(ex[1].value, "checkout failed");
    assert.equal(ex[1].mechanism?.exception_id, 0);
  });

  it("captures with scopes, release and trace context", async () => {
    const store = init();
    L.setUser({ id: "u1" });
    L.setTag("tenant", "acme");
    L.addBreadcrumb({ category: "auth", message: "signed in" });
    L.withScope((s) => {
      s.setTag("step", "pay");
      L.captureException(new TypeError("boom"));
    });
    await tick();
    const [ev] = items(store, "event");
    assert.equal(ev.release, "web@1.0.0");
    assert.equal(ev.environment, "production");
    assert.deepEqual(ev.user, { id: "u1" });
    assert.equal(ev.tags?.tenant, "acme");
    assert.equal(ev.tags?.step, "pay");
    assert.equal(ev.breadcrumbs?.values[0].message, "signed in");
    assert.equal(ev.exception?.values[0].type, "TypeError");
    assert.match(ev.contexts?.trace?.trace_id ?? "", /^[0-9a-f]{32}$/);
    assert.equal(ev.sdk?.name, "loglize.javascript.core");
    assert.equal(store[0][0].trace?.public_key, "pubkey");
  });

  it("describes non-errors and keeps objects as extra", async () => {
    const store = init();
    L.captureException({ code: 42, reason: "nope" });
    await tick();
    const [ev] = items(store, "event");
    assert.match(ev.exception!.values[0].value!, /Object captured as exception with keys: code, reason/);
    assert.deepEqual(ev.extra?.__serialized__, { code: 42, reason: "nope" });
  });

  it("applies beforeSend, ignoreErrors, sampleRate and dedupe", async () => {
    let store = init({ beforeSend: (e) => (e.exception?.values[0].value === "drop me" ? null : { ...e, tags: { ...e.tags, seen: "yes" } }) });
    L.captureException(new Error("drop me"));
    L.captureException(new Error("keep me"));
    await tick();
    assert.equal(items(store, "event").length, 1);
    assert.equal(items(store, "event")[0].tags?.seen, "yes");

    store = init({ ignoreErrors: [/ResizeObserver/] });
    L.captureException(new Error("ResizeObserver loop limit exceeded"));
    await tick();
    assert.equal(items(store, "event").length, 0);

    store = init({ sampleRate: 0 });
    L.captureMessage("x");
    await tick();
    assert.equal(items(store, "event").length, 0);

    store = init();
    const e = new Error("twice");
    L.captureException(e);
    L.captureException(e);
    await tick();
    assert.equal(items(store, "event").length, 1);
  });

  it("captures messages with a level", async () => {
    const store = init();
    L.captureMessage("cache miss storm", "warning");
    await tick();
    const [ev] = items(store, "event");
    assert.equal(ev.level, "warning");
    assert.equal(ev.message?.formatted, "cache miss storm");
  });
});

describe("tracing", () => {
  it("sends a transaction with child spans and the sample rate", async () => {
    const store = init({ tracesSampleRate: 1 });
    await L.startSpan({ name: "GET /orders", op: "http.server" }, async () => {
      L.startSpan({ name: "SELECT orders", op: "db.query", attributes: { "db.system": "postgresql" } }, () => undefined);
      await tick();
      L.captureException(new Error("inside"));
    });
    await tick();
    const [tx] = items(store, "transaction");
    assert.equal(tx.transaction, "GET /orders");
    assert.equal(tx.contexts?.trace?.op, "http.server");
    assert.equal(tx.contexts?.trace?.data?.["loglize.sample_rate"], 1);
    assert.equal(tx.spans?.length, 1);
    assert.equal(tx.spans?.[0].op, "db.query");
    assert.equal(tx.spans?.[0].parent_span_id, tx.contexts?.trace?.span_id);
    const [err] = items(store, "event");
    assert.equal(err.contexts?.trace?.trace_id, tx.contexts?.trace?.trace_id);
    const txEnv = store.find((e) => e[1][0][0].type === "transaction")!;
    assert.equal(txEnv[0].trace?.sample_rate, "1");
    assert.equal(txEnv[0].trace?.transaction, "GET /orders");
  });

  it("does not send unsampled or untraced spans, marks errors", async () => {
    let store = init({ tracesSampleRate: 0 });
    L.startSpan({ name: "x" }, () => undefined);
    await tick();
    assert.equal(items(store, "transaction").length, 0);

    store = init();
    L.startSpan({ name: "no tracing" }, () => undefined);
    await tick();
    assert.equal(items(store, "transaction").length, 0);

    store = init({ tracesSampleRate: 1 });
    assert.throws(() => L.startSpan({ name: "fails" }, () => { throw new Error("x"); }));
    await tick();
    assert.equal(items(store, "transaction")[0].contexts?.trace?.status, "internal_error");
  });

  it("continues an incoming trace and propagates it", async () => {
    const store = init({ tracesSampleRate: 0.000001 });
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    await L.continueTrace({ traceparent, baggage: "loglize-trace_id=4bf92f3577b34da6a3ce929d0e0e4736,loglize-sample_rate=0.5,loglize-sampled=true,other=1" }, () =>
      L.startSpan({ name: "POST /pay", op: "http.server" }, (span) => {
        assert.equal(span.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
        assert.equal(span.parentSpanId, "00f067aa0ba902b7");
        assert.equal(span.sampled, true, "upstream sampling decision wins");
        const data = L.getTraceData("other=1")!;
        assert.match(data.traceparent, new RegExp(`^00-4bf92f3577b34da6a3ce929d0e0e4736-${span.spanId}-01$`));
        assert.match(data.baggage, /^other=1,loglize-/);
        assert.match(data.baggage, /loglize-sample_rate=0.5/);
      }),
    );
    await tick();
    const env = store.find((e) => e[1][0][0].type === "transaction")!;
    assert.equal(env[0].trace?.sample_rate, "0.5");
  });

  it("keeps trace headers round-trippable", () => {
    assert.deepEqual(L.parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00"), { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", parentSpanId: "00f067aa0ba902b7", sampled: false });
    assert.equal(L.parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), undefined);
    assert.deepEqual(L.dscFromBaggage(L.parseBaggage("loglize-release=web%401,x=y")), { release: "web@1" });
  });
});

describe("logs, metrics, crons, feedback", () => {
  it("batches logs with typed attributes and templates", async () => {
    const store = init({ enableLogs: true });
    L.logger.info("order paid", { "order.id": 42, vip: true, total: 9.5 });
    L.logger.warn(L.logger.fmt`retry ${3} for ${"stripe"}`);
    await L.flush();
    const [container] = items(store, "log") as unknown as { items: L.LogItem[] }[];
    assert.equal(container.items.length, 2);
    const [a, b] = container.items;
    assert.equal(a.level, "info");
    assert.deepEqual(a.attributes?.["order.id"], { value: 42, type: "integer" });
    assert.deepEqual(a.attributes?.total, { value: 9.5, type: "double" });
    assert.deepEqual(a.attributes?.["loglize.release"], { value: "web@1.0.0", type: "string" });
    assert.equal(b.body, "retry 3 for stripe");
    assert.deepEqual(b.attributes?.["loglize.message.template"], { value: "retry %s for %s", type: "string" });
    assert.equal(b.severity_number, 13);
  });

  it("does not send logs unless enabled", async () => {
    const store = init();
    L.logger.info("x");
    await L.flush();
    assert.equal(items(store, "log").length, 0);
  });

  it("sends metrics", async () => {
    const store = init();
    L.metrics.count("checkout.completed", 1, { attributes: { plan: "pro" } });
    L.metrics.distribution("checkout.ms", 120.5, { unit: "millisecond" });
    await L.flush();
    const [c] = items(store, "trace_metric") as unknown as { items: L.MetricItem[] }[];
    assert.deepEqual(c.items.map((m) => [m.type, m.name, m.value]), [["counter", "checkout.completed", 1], ["distribution", "checkout.ms", 120.5]]);
    assert.equal(c.items[1].unit, "millisecond");
  });

  it("checks in around a job, with its config", async () => {
    const store = init();
    await L.withMonitor("nightly-billing", async () => tick(), { schedule: { type: "crontab", value: "0 3 * * *" }, checkinMargin: 5 });
    assert.throws(() => L.withMonitor("fails", () => { throw new Error("x"); }));
    const cs = items(store, "check_in") as unknown as Record<string, unknown>[];
    assert.deepEqual(cs.map((c) => [c.monitor_slug, c.status]), [["nightly-billing", "in_progress"], ["nightly-billing", "ok"], ["fails", "in_progress"], ["fails", "error"]]);
    assert.equal(cs[0].check_in_id, cs[1].check_in_id);
    assert.deepEqual(cs[0].monitor_config, { schedule: { type: "crontab", value: "0 3 * * *" }, checkin_margin: 5 });
    assert.equal(typeof cs[1].duration, "number");
  });

  it("sends feedback", async () => {
    const store = init();
    L.captureFeedback({ message: "The pay button does nothing", email: "a@b.test", associatedEventId: "abc" });
    await tick();
    const [fb] = items(store, "feedback");
    assert.equal(fb.type, "feedback");
    assert.equal(fb.contexts?.feedback?.message, "The pay button does nothing");
    assert.equal(fb.contexts?.feedback?.contact_email, "a@b.test");
  });
});

describe("transport", () => {
  it("serializes envelopes and honours rate limits", async () => {
    const bodies: string[] = [];
    let first = true;
    const dropped: string[] = [];
    const t = L.createTransport({ recordDropped: (r, c) => dropped.push(`${r}:${c}`) }, (req) => {
      bodies.push(String(req.body));
      const res = first ? { statusCode: 429, headers: { "x-loglize-rate-limits": "60:error;log_item:organization:quota" } } : { statusCode: 200 };
      first = false;
      return Promise.resolve(res);
    });
    const env = L.createEnvelope({ event_id: "e1" }, [[{ type: "event" }, { message: { formatted: "a" } }]]);
    await t.send(env);
    await t.send(env);
    await t.send(L.createEnvelope({}, [[{ type: "transaction" }, {}]]));
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], '{"event_id":"e1"}\n{"type":"event"}\n{"message":{"formatted":"a"}}\n');
    assert.deepEqual(dropped, ["ratelimit_backoff:error"]);
  });

  it("gives binary attachments a length", () => {
    const out = L.serializeEnvelope(L.createEnvelope({}, [[{ type: "attachment", filename: "a.bin" }, new Uint8Array([1, 2, 3])]])) as Uint8Array;
    const text = new TextDecoder().decode(out);
    assert.match(text, /"length":3/);
  });
});

describe("ai and mcp", () => {
  it("records token usage", async () => {
    const store = init({ tracesSampleRate: 1 });
    await L.startSpan({ name: "agent" }, () =>
      L.instrumentAiCall({ provider: "openai", model: "gpt-4o" }, async () => ({ model: "gpt-4o-2024", usage: { prompt_tokens: 12, completion_tokens: 30 } })),
    );
    await tick();
    const [tx] = items(store, "transaction");
    const s = tx.spans![0];
    assert.equal(s.op, "gen_ai.chat");
    assert.equal(s.data?.["gen_ai.usage.input_tokens"], 12);
    assert.equal(s.data?.["gen_ai.response.model"], "gpt-4o-2024");
  });

  it("wraps MCP tool handlers", async () => {
    const store = init({ tracesSampleRate: 1 });
    const tools: Record<string, (...a: unknown[]) => unknown> = {};
    const server = L.wrapMcpServer({ tool(name: string, _desc: string, handler: (...a: unknown[]) => unknown) { tools[name] = handler; } });
    server.tool("lookup_order", "Find an order", async () => ({ content: [] }));
    await tools.lookup_order({ id: 1 }, { sessionId: "s1" });
    await tick();
    const [tx] = items(store, "transaction");
    assert.equal(tx.transaction, "tools/call lookup_order");
    assert.equal(tx.contexts?.trace?.data?.["mcp.tool.name"], "lookup_order");
  });
});
