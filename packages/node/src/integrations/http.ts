// HTTP: one isolation scope, trace and http.server span per incoming request; breadcrumbs, http.client spans and
// trace headers for outgoing requests (node:http, node:https and fetch/undici); per-minute request sessions.

import {
  addBreadcrumb,
  continueTrace,
  getActiveSpan,
  getClient,
  getIsolationScope,
  getTraceData,
  makeBaggage,
  makeTraceparent,
  safe,
  shouldPropagateTo,
  startInactiveSpan,
  withActiveSpan,
  withIsolationScope,
  type Client,
  type Integration,
  type RequestData,
  type Span,
} from "@loglize/core";
import * as dc from "node:diagnostics_channel";
import { syncBuiltinESMExports } from "node:module";
import type * as http from "node:http";
import httpModule from "node:http";
import httpsModule from "node:https";

// The modules themselves (not a namespace copy): request/get and Server.prototype are patched on them.
const httpMod = httpModule as unknown as typeof http;
const httpsMod = httpsModule as unknown as typeof import("node:https");

export interface HttpOptions {
  /** Outgoing requests: breadcrumbs (default true). */
  breadcrumbs?: boolean;
  /** Incoming requests that get no span or session (health checks): path patterns. Default /healthz, /readyz, /livez, /health, /metrics and envelope paths. */
  ignoreIncomingRequests?: (string | RegExp)[];
  /** Outgoing requests to ignore entirely (no breadcrumb, span or headers). */
  ignoreOutgoingRequests?: (string | RegExp)[];
  /** Per-request sessions for release health (default true when autoSessionTracking is not false). */
  trackSessions?: boolean;
}

// Health checks, and envelope endpoints (a server that relays the SDK's own envelopes must not trace them, or each
// relayed envelope would produce another one).
const DEFAULT_IGNORE = [/^\/(healthz|readyz|livez|health|metrics)\/?$/, /^\/api\/[\w-]+\/envelope\/?$/];
const SENSITIVE = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

function matches(s: string, ps: (string | RegExp)[]): boolean {
  return ps.some((p) => (typeof p === "string" ? s.includes(p) : p.test(s)));
}

function requestData(req: http.IncomingMessage, pii: boolean): RequestData {
  const host = req.headers.host ?? "localhost";
  const proto = (req.socket as { encrypted?: boolean }).encrypted || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  const [path, query] = (req.url ?? "/").split("?", 2);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || (!pii && SENSITIVE.test(k))) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  const out: RequestData = { method: req.method, url: `${proto}://${host}${path}`, headers };
  if (query) out.query_string = query;
  if (pii) {
    const ip = (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? req.socket.remoteAddress;
    if (ip) out.env = { REMOTE_ADDR: ip };
  }
  return out;
}

/** The route template when a framework (Express, Nest on Express) put one on the request. */
function routeOf(req: http.IncomingMessage): string | undefined {
  const r = req as unknown as { route?: { path?: unknown }; baseUrl?: string };
  if (r.route && typeof r.route.path === "string") return `${r.baseUrl ?? ""}${r.route.path}` || "/";
  return undefined;
}

// ─── Sessions (request mode) ────────────────────────────────────────────────

interface RequestSession {
  errored?: boolean;
  crashed?: boolean;
}

class SessionAggregates {
  private buckets = new Map<string, { exited: number; errored: number; crashed: number }>();
  private timer: ReturnType<typeof setInterval>;
  constructor(private client: Client) {
    this.timer = setInterval(() => this.send(), 60_000);
    this.timer.unref();
    client.on("flush", () => this.send());
  }
  end(s: RequestSession): void {
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    const b = this.buckets.get(minute) ?? { exited: 0, errored: 0, crashed: 0 };
    if (s.crashed) b.crashed++;
    else if (s.errored) b.errored++;
    else b.exited++;
    this.buckets.set(minute, b);
  }
  send(): void {
    if (!this.buckets.size) return;
    const aggregates = [...this.buckets].map(([started, c]) => ({ started, ...c }));
    this.buckets.clear();
    this.client.captureSessionAggregates(aggregates);
  }
  stop(): void {
    clearInterval(this.timer);
  }
}

// ─── Outgoing request arguments ─────────────────────────────────────────────

/** request(url[, options][, cb]) or request(options[, cb]): the URL, method and a writable copy of the headers. */
function prepareClientArgs(args: unknown[], defaultProto: string) {
  let i = 0;
  let base: URL | undefined;
  if (typeof args[0] === "string" || args[0] instanceof URL) {
    base = new URL(String(args[0]));
    i = 1;
  }
  const opts = args[i] && typeof args[i] === "object" && typeof args[i] !== "function" ? ({ ...(args[i] as http.RequestOptions) } as http.RequestOptions) : undefined;
  const rest = opts ? args.slice(i + 1) : args.slice(i);
  const o: http.RequestOptions = opts ?? {};
  const proto = o.protocol ?? base?.protocol ?? defaultProto;
  const host = o.hostname ?? (o.host ? String(o.host).split(":")[0] : undefined) ?? base?.hostname ?? "localhost";
  const port = o.port ?? base?.port ?? "";
  const path = o.path ?? (base ? base.pathname + base.search : "/");
  const method = (o.method ?? "GET").toUpperCase();
  const url = `${proto}//${host}${port ? `:${port}` : ""}${path}`;
  const headers: Record<string, string | string[] | number> = { ...(o.headers as Record<string, string | string[] | number> | undefined) };
  const setArgs = (h: Record<string, unknown>): unknown[] => {
    const next = { ...o, headers: h } as http.RequestOptions;
    return base ? [base, next, ...rest] : [next, ...rest];
  };
  return { url, method, headers, setArgs };
}

// ─── Integration ────────────────────────────────────────────────────────────

export function httpIntegration(options: HttpOptions = {}): Integration {
  const ignoreIn = options.ignoreIncomingRequests ?? DEFAULT_IGNORE;
  const ignoreOut = options.ignoreOutgoingRequests ?? [];
  let sessions: SessionAggregates | undefined;

  const wrapServer = (proto: { emit: (...a: unknown[]) => boolean }) => {
    const orig = proto.emit as ((...a: unknown[]) => boolean) & { __loglize__?: boolean };
    if (orig.__loglize__) return;
    const wrapped = function (this: unknown, event: unknown, ...args: unknown[]): boolean {
      const client = getClient();
      if (event !== "request" || !client?.isEnabled()) return orig.call(this, event, ...args);
      const req = args[0] as http.IncomingMessage;
      const res = args[1] as http.ServerResponse;
      const path = (req.url ?? "/").split("?")[0];
      const ignored = matches(path, ignoreIn) || req.method === "OPTIONS" || req.method === "HEAD";
      return withIsolationScope((iso) => {
        iso.request = requestData(req, !!client.options.sendDefaultPii);
        iso.setTransactionName(`${req.method} ${path}`);
        const session: RequestSession = {};
        if (!ignored) iso.session = session;
        const headers = { traceparent: req.headers.traceparent as string | undefined, baggage: req.headers.baggage };
        return continueTrace(headers, () => {
          if (ignored) return orig.call(this, event, ...args);
          const span = startInactiveSpan({
            name: `${req.method} ${path}`,
            op: "http.server",
            origin: "auto.http.node",
            forceTransaction: true,
            attributes: {
              "http.request.method": req.method,
              "url.path": path,
              "url.full": iso.request?.url,
              "loglize.source": "url",
              "server.address": req.headers.host,
              "user_agent.original": req.headers["user-agent"],
            },
            samplingContext: { request: req },
          });
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            const route = routeOf(req);
            if (route) {
              span.updateName(`${req.method} ${route}`);
              span.setAttribute("http.route", route);
              span.setAttribute("loglize.source", "route");
              iso.setTransactionName(`${req.method} ${route}`);
            }
            span.setHttpStatus(res.statusCode);
            if (!res.writableFinished) span.setStatus("cancelled");
            span.end();
            if (res.statusCode >= 500) session.errored = true;
            sessions?.end(session);
          };
          res.once("finish", finish);
          res.once("close", finish);
          return withActiveSpan(span, () => orig.call(this, event, ...args));
        });
      });
    };
    (wrapped as unknown as { __loglize__: boolean }).__loglize__ = true;
    proto.emit = wrapped;
  };

  const outgoing = new WeakMap<object, { span?: Span; url: string; method: string; start: number }>();

  const startOutgoing = (key: object, method: string, url: string, setHeader: (k: string, v: string) => void, hasHeader: (k: string) => boolean) => {
    const client = getClient();
    if (!client?.isEnabled()) return;
    if (client.dsn && url.includes(client.dsn.host) && url.includes("/envelope/")) return; // the SDK's own requests
    if (matches(url, ignoreOut)) return;
    const parent = getActiveSpan();
    let span: Span | undefined;
    if (parent) {
      const u = safe(() => new URL(url));
      span = startInactiveSpan({
        name: `${method} ${u ? u.origin + u.pathname : url}`,
        op: "http.client",
        origin: "auto.http.node",
        attributes: { "http.request.method": method, "url.full": url, "server.address": u?.hostname, "server.port": u?.port ? Number(u.port) : undefined },
      });
    }
    if (shouldPropagateTo(url, client.options.tracePropagationTargets) && !hasHeader("traceparent")) {
      if (span) {
        setHeader("traceparent", makeTraceparent(span.traceId, span.spanId, span.sampled));
        setHeader("baggage", makeBaggage(client.dscOf(span.root) ?? {}));
      } else {
        const d = getTraceData();
        if (d) {
          setHeader("traceparent", d.traceparent);
          if (d.baggage) setHeader("baggage", d.baggage);
        }
      }
    }
    outgoing.set(key, { span, url, method, start: Date.now() });
  };

  const endOutgoing = (key: object, status: number | undefined, error?: unknown) => {
    const o = outgoing.get(key);
    if (!o) return;
    outgoing.delete(key);
    if (options.breadcrumbs !== false) {
      addBreadcrumb({
        type: "http",
        category: "http",
        level: error || (status ?? 0) >= 500 ? "error" : (status ?? 0) >= 400 ? "warning" : "info",
        data: { method: o.method, url: o.url.split("?")[0], ...(status ? { status_code: status } : {}), ...(error ? { error: String(error) } : {}) },
      });
    }
    if (o.span) {
      if (status) o.span.setHttpStatus(status);
      if (error) o.span.setStatus("internal_error");
      o.span.end();
    }
  };

  return {
    name: "Http",
    setupOnce() {
      wrapServer(httpMod.Server.prototype as unknown as { emit: (...a: unknown[]) => boolean });
      wrapServer(httpsMod.Server.prototype as unknown as { emit: (...a: unknown[]) => boolean });

      // node:http / node:https clients: request() and get() are wrapped so the trace headers go into the options
      // before the request is built (diagnostics_channel's request.start comes after the headers are sent).
      for (const mod of [httpMod, httpsMod] as unknown[]) {
        const m = mod as unknown as Record<string, ((...a: unknown[]) => http.ClientRequest) & { __loglize__?: boolean }>;
        for (const fn of ["request", "get"] as const) {
          const orig = m[fn];
          if (!orig || orig.__loglize__) continue;
          const defaultProto = mod === httpsMod ? "https:" : "http:";
          const wrapped = function (this: unknown, ...args: unknown[]): http.ClientRequest {
            const prepared = safe(() => prepareClientArgs(args, defaultProto));
            if (!prepared) return orig.apply(this, args);
            const { url, method, headers, setArgs } = prepared;
            let started = false;
            safe(() => {
              startOutgoing(prepared, method, url, (k, v) => (headers[k] = v), (k) => Object.keys(headers).some((h) => h.toLowerCase() === k));
              started = true;
            });
            const req = orig.apply(this, setArgs(headers));
            if (started) {
              const o = outgoing.get(prepared);
              if (o) {
                outgoing.delete(prepared);
                outgoing.set(req, o);
              }
            }
            return req;
          };
          (wrapped as unknown as { __loglize__: boolean }).__loglize__ = true;
          m[fn] = wrapped as typeof orig;
        }
      }
      safe(() => syncBuiltinESMExports());
      dc.subscribe("http.client.response.finish", (msg) => {
        const m = msg as { request: object; response: http.IncomingMessage };
        safe(() => endOutgoing(m.request, m.response.statusCode));
      });
      dc.subscribe("http.client.request.error", (msg) => {
        const m = msg as { request: object; error: unknown };
        safe(() => endOutgoing(m.request, undefined, m.error));
      });

      // fetch (undici)
      dc.subscribe("undici:request:create", (msg) => {
        const req = (msg as { request: { method: string; origin: string; path: string; headers: string | string[]; addHeader?: (k: string, v: string) => void } }).request;
        const has = (k: string) => {
          const h = req.headers;
          if (Array.isArray(h)) return h.some((x, i) => i % 2 === 0 && String(x).toLowerCase() === k);
          return typeof h === "string" && h.toLowerCase().includes(`${k}:`);
        };
        safe(() => startOutgoing(req, req.method, `${req.origin}${req.path}`, (k, v) => req.addHeader?.(k, v), has));
      });
      dc.subscribe("undici:request:headers", (msg) => {
        const m = msg as { request: object; response: { statusCode: number } };
        safe(() => endOutgoing(m.request, m.response.statusCode));
      });
      dc.subscribe("undici:request:error", (msg) => {
        const m = msg as { request: object; error: unknown };
        safe(() => endOutgoing(m.request, undefined, m.error));
      });
    },
    setup(client) {
      if (options.trackSessions !== false && client.options.autoSessionTracking !== false && client.options.release) {
        sessions = new SessionAggregates(client);
        client.on("close", () => sessions?.stop());
      }
      client.on("afterSendEvent", (event) => {
        if (event.type || (event.level !== "error" && event.level !== "fatal")) return;
        const s = getIsolationScope().session as RequestSession | undefined;
        if (s) s.errored = true;
      });
    },
  };
}
