// Browser tracing: a pageload span from navigation start, a navigation span per route change, http.client spans
// for fetch/XHR with trace headers on same-origin (or tracePropagationTargets) requests, and Web Vitals (LCP, CLS,
// INP, FCP, TTFB) as measurements on the pageload.

import {
  getActiveSpan,
  getClient,
  getCurrentScope,
  getIsolationScope,
  makeBaggage,
  makeTraceparent,
  newPropagationContext,
  safe,
  shouldPropagateTo,
  startInactiveSpan,
  withActiveSpan,
  type Integration,
  type Span,
} from "@loglize/core";
import { on } from "./instrument.js";

export interface BrowserTracingOptions {
  /** Pageload span (default true). */
  instrumentPageLoad?: boolean;
  /** Navigation span per history change (default true). */
  instrumentNavigation?: boolean;
  /** A route span ends this long after the last request finished (default 1000 ms). */
  idleTimeout?: number;
  /** And after this long at most (default 30 s). */
  finalTimeout?: number;
  /** Turns a URL path into a route name ("/orders/42" -> "/orders/:id"); default numeric and uuid segments. */
  routeName?: (path: string) => string;
}

const w = (typeof window !== "undefined" ? window : undefined) as (Window & typeof globalThis) | undefined;

/** "/orders/42/items/9f1c…" -> "/orders/:id/items/:id": keeps names from exploding per id. */
export function defaultRouteName(path: string): string {
  return path
    .split("/")
    .map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{24,}$/i.test(seg) ? ":id" : seg))
    .join("/");
}

function sameOrigin(url: string): boolean {
  if (!w) return false;
  return safe(() => new URL(url, w.location.href).origin === w.location.origin) ?? false;
}

/** A root span that ends once the page goes quiet. */
class IdleSpan {
  readonly span: Span;
  private open = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private finalTimer: ReturnType<typeof setTimeout>;
  private ended = false;
  constructor(span: Span, private idle: number, final: number, private onEnd: () => void) {
    this.span = span;
    this.finalTimer = setTimeout(() => this.end("deadline_exceeded"), final);
    this.armIdle();
  }
  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.open === 0) this.idleTimer = setTimeout(() => this.end(), this.idle);
  }
  pushActivity() {
    this.open++;
    if (this.idleTimer) clearTimeout(this.idleTimer);
  }
  popActivity() {
    this.open = Math.max(0, this.open - 1);
    this.armIdle();
  }
  end(status?: "deadline_exceeded" | "cancelled") {
    if (this.ended) return;
    this.ended = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    clearTimeout(this.finalTimer);
    if (status && !this.span.status) this.span.setStatus(status);
    this.onEnd();
    this.span.end();
  }
  get done() {
    return this.ended;
  }
}

export function browserTracingIntegration(options: BrowserTracingOptions = {}): Integration {
  const idle = options.idleTimeout ?? 1000;
  const final = options.finalTimeout ?? 30_000;
  const route = options.routeName ?? defaultRouteName;
  let current: IdleSpan | undefined;
  const vitals = new WebVitals();

  const startRoute = (op: "pageload" | "navigation", path: string, startTime?: number) => {
    current?.end("cancelled");
    // A new trace per route: errors and requests on this page belong to it.
    getIsolationScope().setPropagationContext(newPropagationContext());
    const span = startInactiveSpan({
      name: route(path),
      op,
      origin: `auto.${op}.browser`,
      forceTransaction: true,
      startTime,
      attributes: { "url.path": path, "url.full": w?.location.href, "loglize.source": options.routeName ? "route" : "url" },
    });
    const idleSpan = new IdleSpan(span, idle, final, () => {
      if (op === "pageload") vitals.applyTo(span);
      if (getCurrentScope().span === span) getCurrentScope().span = undefined;
    });
    current = idleSpan;
    // Make the route span the parent of what happens next: in a page the top-level current scope lives as long
    // as the page, so it keeps the span until the route ends.
    getCurrentScope().span = span;
    return idleSpan;
  };

  return {
    name: "BrowserTracing",
    setup(client) {
      if (!w || !client.tracingEnabled()) return;
      // Spans started anywhere on this page attach to the current route span.
      client.on("spanStart", (span) => {
        if (current && !current.done && span !== current.span && span.root === current.span) current.pushActivity();
      });
      client.on("spanEnd", (span) => {
        if (current && !current.done && span !== current.span && span.root === current.span) current.popActivity();
      });
    },
    afterAllSetup(client) {
      if (!w) return;
      const tracing = client.tracingEnabled();
      if (tracing) {
        vitals.observe();
        if (options.instrumentPageLoad !== false) {
          const t0 = (w.performance?.timeOrigin ?? Date.now()) / 1000;
          startRoute("pageload", w.location.pathname, t0);
          addNavigationTimings(current!.span);
        }
        if (options.instrumentNavigation !== false) {
          on("history", (from, to) => {
            const a = safe(() => new URL(from).pathname);
            const b = safe(() => new URL(to).pathname);
            if (b && a !== b) startRoute("navigation", b);
          });
        }
        w.addEventListener("visibilitychange", () => {
          if (w.document.visibilityState === "hidden") current?.end("cancelled");
        });
      }

      // fetch / XHR: child spans and trace headers (headers even with tracing off, so backend errors link up).
      const begin = (method: string, url: string, setHeader: (k: string, v: string) => void) => {
        const c = getClient();
        if (!c?.dsn || (url.includes(c.dsn.host) && url.includes("/envelope/"))) return undefined;
        const parent = current && !current.done ? current.span : getActiveSpan();
        const span = parent && tracing
          ? withActiveSpan(parent, () =>
              startInactiveSpan({ name: `${method} ${url.split("?")[0]}`, op: "http.client", origin: "auto.http.browser", attributes: { "http.request.method": method, "url.full": url } }),
            )
          : undefined;
        const abs = safe(() => new URL(url, w.location.href).href) ?? url;
        if (shouldPropagateTo(abs, c.options.tracePropagationTargets, sameOrigin)) {
          if (span) {
            setHeader("traceparent", makeTraceparent(span.traceId, span.spanId, span.sampled));
            setHeader("baggage", makeBaggage(c.dscOf(span.root) ?? {}));
          } else {
            const p = getIsolationScope().propagationContext;
            setHeader("traceparent", makeTraceparent(p.traceId, p.spanId, p.sampled));
          }
        }
        return span;
      };
      on("fetchStart", (d) => {
        const [input, init] = d.args;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        const span = begin(d.method, d.url, (k, v) => {
          if (!headers.has(k)) headers.set(k, v);
        });
        d.state.span = span;
        if (headers.has("traceparent")) d.args[1] = { ...init, headers };
      });
      on("fetchEnd", (d) => {
        const span = d.state.span as Span | undefined;
        if (!span) return;
        if (d.status) span.setHttpStatus(d.status);
        if (d.error) span.setStatus("internal_error");
        span.end();
      });
      on("xhrStart", (d) => {
        d.state.span = begin(d.method, d.url, (k, v) => safe(() => d.xhr.setRequestHeader(k, v)));
      });
      on("xhrEnd", (d) => {
        const span = d.state.span as Span | undefined;
        if (!span) return;
        if (d.status) span.setHttpStatus(d.status);
        span.end();
      });
    },
  };
}

/** DNS, connect, request and response phases of the page's own navigation as spans of the pageload. */
function addNavigationTimings(pageload: Span): void {
  const nav = safe(() => w!.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined);
  if (!nav) return;
  const origin = (w!.performance.timeOrigin ?? 0) / 1000;
  const at = (ms: number) => origin + ms / 1000;
  const child = (name: string, op: string, start: number, end: number) => {
    if (!(end > start)) return;
    withActiveSpan(pageload, () => startInactiveSpan({ name, op, startTime: at(start), origin: "auto.ui.browser.metrics" })).end(at(end));
  };
  child("DNS", "browser.dns", nav.domainLookupStart, nav.domainLookupEnd);
  child("Connect", "browser.connect", nav.connectStart, nav.connectEnd);
  child("Request", "browser.request", nav.requestStart, nav.responseStart);
  child("Response", "browser.response", nav.responseStart, nav.responseEnd);
  child("DOM content loaded", "browser.domContentLoadedEvent", nav.domContentLoadedEventStart, nav.domContentLoadedEventEnd);
  child("Load", "browser.loadEvent", nav.loadEventStart, nav.loadEventEnd);
}

/** Web Vitals from PerformanceObserver, kept until the pageload ends. */
class WebVitals {
  private m: Record<string, { value: number; unit: string }> = {};
  observe(): void {
    if (!w || typeof PerformanceObserver === "undefined") return;
    const obs = (type: string, cb: (entries: PerformanceEntry[]) => void, extra: Record<string, unknown> = {}) =>
      safe(() => new PerformanceObserver((list) => cb(list.getEntries())).observe({ type, buffered: true, ...extra } as PerformanceObserverInit));
    obs("largest-contentful-paint", (es) => {
      const last = es[es.length - 1];
      if (last) this.m.lcp = { value: last.startTime, unit: "millisecond" };
    });
    obs("paint", (es) => {
      for (const e of es) if (e.name === "first-contentful-paint") this.m.fcp = { value: e.startTime, unit: "millisecond" };
    });
    let cls = 0;
    obs("layout-shift", (es) => {
      for (const e of es as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) cls += e.value;
      this.m.cls = { value: Math.round(cls * 10000) / 10000, unit: "" };
    });
    let inp = 0;
    obs(
      "event",
      (es) => {
        for (const e of es as (PerformanceEntry & { interactionId?: number })[]) if (e.interactionId && e.duration > inp) inp = e.duration;
        if (inp) this.m.inp = { value: inp, unit: "millisecond" };
      },
      { durationThreshold: 40 },
    );
    const nav = safe(() => w.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined);
    if (nav && nav.responseStart > 0) this.m.ttfb = { value: nav.responseStart, unit: "millisecond" };
  }
  applyTo(span: Span): void {
    for (const [k, v] of Object.entries(this.m)) span.setMeasurement(k, v.value, v.unit);
  }
}
