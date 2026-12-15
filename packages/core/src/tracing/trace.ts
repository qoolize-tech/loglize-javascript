// Starting spans, the active span, sampling and continuing incoming traces.

import { getCarrier, getCurrentScope, getIsolationScope } from "../carrier.js";
import type { Client } from "../client.js";
import { getClient } from "../sdk.js";
import type { Scope } from "../scope.js";
import { randomHex } from "../utils.js";
import { dscFromBaggage, makeBaggage, makeTraceparent, parseBaggage, parseTraceparent } from "./propagation.js";
import { Span, type SpanAttributes } from "./span.js";

export interface StartSpanOptions {
  name: string;
  op?: string;
  attributes?: SpanAttributes;
  startTime?: number;
  /** The parent; default: the active span. null starts a new trace segment. */
  parentSpan?: Span | null;
  /** A new root span (sent as its own transaction) even when a span is active. */
  forceTransaction?: boolean;
  /** Who started it: "manual", "auto.http.node", ... */
  origin?: string;
  /** Extra data for tracesSampler. */
  samplingContext?: Record<string, unknown>;
}

export function getActiveSpan(): Span | undefined {
  return getCurrentScope().span as Span | undefined;
}

export function getRootSpan(span: Span): Span {
  return span.root;
}

function sample(client: Client | undefined, name: string, attributes: SpanAttributes | undefined, parentSampled: boolean | undefined, extra?: Record<string, unknown>): { sampled: boolean; rate?: number } {
  if (!client || !client.tracingEnabled()) return { sampled: false };
  const o = client.options;
  let rate: number | boolean | undefined;
  if (o.tracesSampler) {
    try {
      rate = o.tracesSampler({ name, attributes, parentSampled, ...extra });
    } catch {
      rate = undefined;
    }
  } else if (parentSampled !== undefined) {
    rate = parentSampled;
  } else {
    rate = o.tracesSampleRate;
  }
  if (typeof rate === "boolean") return { sampled: rate, rate: rate ? 1 : 0 };
  if (typeof rate !== "number" || !(rate >= 0 && rate <= 1)) return { sampled: false };
  const sampled = Math.random() < rate;
  if (!sampled) client.recordDropped("sample_rate", "transaction", 1);
  return { sampled, rate };
}

/** A span with its parent, sampling and owner decided, not made active. */
export function createSpan(opts: StartSpanOptions): Span {
  const client = getClient();
  const scope = getCurrentScope();
  const iso = getIsolationScope();
  const parent = opts.parentSpan === null || opts.forceTransaction ? undefined : (opts.parentSpan ?? (scope.span as Span | undefined));
  if (parent) {
    return new Span({
      name: opts.name,
      op: opts.op,
      attributes: opts.attributes,
      startTime: opts.startTime,
      traceId: parent.traceId,
      parent,
      sampled: parent.sampled && parent.root.endTime === undefined,
      origin: opts.origin,
      owner: client,
    });
  }
  // A root: continues the isolation scope's trace (an incoming request's traceparent), else starts it.
  const p = iso.propagationContext;
  const parentSampled = p.parentSpanId ? p.sampled : undefined;
  const { sampled, rate } = parentSampled !== undefined && p.dsc
    ? sampleWithUpstream(client, opts, parentSampled, p.dsc)
    : sample(client, opts.name, opts.attributes, parentSampled, opts.samplingContext);
  const span = new Span({
    name: opts.name,
    op: opts.op,
    attributes: opts.attributes,
    startTime: opts.startTime,
    traceId: p.traceId,
    parentSpanId: p.parentSpanId,
    sampled,
    sampleRate: rate,
    origin: opts.origin,
    scopes: { scope, isolationScope: iso },
    dsc: p.dsc,
    owner: client,
  });
  return span;
}

function sampleWithUpstream(client: Client | undefined, opts: StartSpanOptions, upstream: boolean, dsc: Record<string, string>): { sampled: boolean; rate?: number } {
  const rate = Number(dsc.sample_rate);
  const r = sample(client, opts.name, opts.attributes, upstream, opts.samplingContext);
  return { sampled: r.sampled, rate: Number.isFinite(rate) ? rate : r.rate };
}

function withActive<T>(span: Span, cb: () => T): T {
  return getCarrier().strategy.withScope((scope) => {
    scope.span = span;
    return cb();
  });
}

/**
 * Runs cb inside a new active span and ends the span when cb returns (or its promise settles). A throw or
 * rejection marks the span as an error and is rethrown.
 */
export function startSpan<T>(opts: StartSpanOptions, cb: (span: Span) => T): T {
  const span = createSpan(opts);
  return withActive(span, () => {
    let result: T;
    try {
      result = cb(span);
    } catch (e) {
      span.setStatus("internal_error");
      span.end();
      throw e;
    }
    if (result && typeof (result as { then?: unknown }).then === "function") {
      return (result as unknown as Promise<unknown>).then(
        (v) => {
          span.end();
          return v;
        },
        (e) => {
          span.setStatus("internal_error");
          span.end();
          throw e;
        },
      ) as unknown as T;
    }
    span.end();
    return result;
  });
}

/** Like startSpan, but the span stays open until cb calls span.end(). */
export function startSpanManual<T>(opts: StartSpanOptions, cb: (span: Span, finish: () => void) => T): T {
  const span = createSpan(opts);
  return withActive(span, () => cb(span, () => span.end()));
}

/** A span that is not made active (for work that starts and ends in different places). */
export function startInactiveSpan(opts: StartSpanOptions): Span {
  return createSpan(opts);
}

/** Runs cb with span as the active span (or none for null). */
export function withActiveSpan<T>(span: Span | null, cb: (scope: Scope) => T): T {
  return getCarrier().strategy.withScope((scope) => {
    scope.span = span ?? undefined;
    return cb(scope);
  });
}

/**
 * Continues a trace from incoming headers: the next root span in cb belongs to it. Servers call it per request
 * inside the request's isolation scope.
 */
export function continueTrace<T>(headers: { traceparent?: string | null; baggage?: string | string[] | null }, cb: () => T): T {
  return getCarrier().strategy.withIsolationScope((iso) => {
    const tp = parseTraceparent(headers.traceparent ?? undefined);
    const dsc = dscFromBaggage(parseBaggage(headers.baggage ?? undefined)) as Record<string, string> | undefined;
    // The sampled flag only says "no" when the sender decided so (baggage loglize-sampled=false): a service that
    // did not decide (tracing off there) sends 00 too, and must not turn tracing off downstream.
    const sampled = tp?.sampled ? true : dsc?.sampled === "false" ? false : undefined;
    iso.setPropagationContext(
      tp
        ? { traceId: tp.traceId, parentSpanId: tp.parentSpanId, spanId: randomHex(16), sampled, dsc: dsc?.trace_id ? dsc : undefined }
        : { traceId: randomHex(32), spanId: randomHex(16) },
    );
    return getCarrier().strategy.withScope((scope) => {
      scope.span = undefined;
      return cb();
    });
  });
}

/** traceparent and baggage for an outgoing request from the active span (or the current trace). */
export function getTraceData(existingBaggage?: string | null): { traceparent: string; baggage: string } | undefined {
  const client = getClient();
  if (!client?.dsn) return undefined;
  const span = getActiveSpan();
  if (span) {
    const dsc = client.dscOf(span.root);
    return { traceparent: makeTraceparent(span.traceId, span.spanId, span.sampled), baggage: makeBaggage(dsc ?? {}, existingBaggage) };
  }
  const p = getIsolationScope().propagationContext;
  const dsc: Record<string, string> = p.dsc
    ? { ...p.dsc }
    : {
        trace_id: p.traceId,
        public_key: client.dsn.publicKey,
        ...(client.options.release ? { release: client.options.release } : {}),
        ...(client.options.environment ? { environment: client.options.environment } : {}),
        ...(p.sampled !== undefined ? { sampled: String(p.sampled) } : {}),
      };
  return { traceparent: makeTraceparent(p.traceId, p.spanId, p.sampled), baggage: makeBaggage(dsc, existingBaggage) };
}

/** Whether an outgoing request to url gets trace headers. */
export function shouldPropagateTo(url: string, targets: (string | RegExp)[] | undefined, sameOrigin?: (url: string) => boolean): boolean {
  if (!targets) return sameOrigin ? sameOrigin(url) : true;
  return targets.some((t) => (typeof t === "string" ? url.includes(t) : t.test(url)));
}
