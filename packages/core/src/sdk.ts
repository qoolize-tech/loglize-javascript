// The functions apps call: Loglize.init(), captureException(), setUser(), logger.info(), metrics.count() ...

import { getCarrier, getCurrentScope, getGlobalScope, getIsolationScope } from "./carrier.js";
import { Client, type ClientOptions } from "./client.js";
import type { Scope } from "./scope.js";
import type {
  Breadcrumb,
  CheckIn,
  Event,
  EventHint,
  FeedbackInput,
  MonitorConfig,
  SeverityLevel,
  User,
} from "./types.js";
import { safe, timestampInSeconds, uuid4 } from "./utils.js";

export function getClient<C extends Client = Client>(): C | undefined {
  return getCarrier().client as C | undefined;
}

/** Creates the client, binds it and sets its integrations up. Platform packages wrap this in their init(). */
export function initAndBind<O extends ClientOptions>(ClientClass: new (o: O) => Client, options: O): Client {
  const client = new ClientClass(options);
  getCarrier().client = client;
  client.setupIntegrations();
  return client;
}

type CaptureContext = Partial<Pick<Scope, "tags" | "extra" | "contexts" | "level" | "fingerprint">> & { user?: User };

function scopeFor(ctx: CaptureContext | ((scope: Scope) => Scope) | undefined): Scope | undefined {
  if (!ctx) return undefined;
  const s = getCurrentScope().clone();
  s.breadcrumbs = [];
  s.processors = [];
  s.attachments = [];
  if (typeof ctx === "function") return ctx(s);
  if (ctx.tags) s.setTags(ctx.tags);
  if (ctx.extra) s.setExtras(ctx.extra);
  if (ctx.contexts) for (const [k, v] of Object.entries(ctx.contexts)) if (v) s.setContext(k, v);
  if (ctx.level) s.setLevel(ctx.level);
  if (ctx.fingerprint) s.setFingerprint(ctx.fingerprint);
  if (ctx.user) s.setUser(ctx.user);
  return s;
}

/** Sends an error. Returns the event id (or "" when the SDK is off). */
export function captureException(exception: unknown, context?: CaptureContext | ((scope: Scope) => Scope) | EventHint): string {
  const client = getClient();
  if (!client) return "";
  const isHint = !!context && typeof context === "object" && ("mechanism" in context || "originalException" in context || "attachments" in context);
  const hint: EventHint = isHint ? (context as EventHint) : {};
  hint.syntheticException ??= new Error("Loglize synthetic exception");
  return client.captureException(exception, hint, isHint ? undefined : scopeFor(context as CaptureContext));
}

export function captureMessage(message: string, levelOrContext?: SeverityLevel | CaptureContext): string {
  const client = getClient();
  if (!client) return "";
  const level = typeof levelOrContext === "string" ? levelOrContext : (levelOrContext?.level ?? "info");
  const scope = typeof levelOrContext === "object" ? scopeFor(levelOrContext) : undefined;
  return client.captureMessage(message, level, { syntheticException: new Error(message) }, scope);
}

export function captureEvent(event: Event, hint?: EventHint): string {
  return getClient()?.captureEvent(event, hint) ?? "";
}

/** Sends a message from a user (a feedback form). */
export function captureFeedback(feedback: FeedbackInput): string {
  return getClient()?.captureFeedback(feedback) ?? "";
}

export function addBreadcrumb(crumb: Breadcrumb, hint?: Record<string, unknown>): void {
  const client = getClient();
  const max = client?.options.maxBreadcrumbs ?? 100;
  let c: Breadcrumb | null = { timestamp: timestampInSeconds(), ...crumb };
  const before = client?.options.beforeBreadcrumb;
  if (before) c = safe(() => before(c!, hint)) ?? null;
  if (c) getIsolationScope().addBreadcrumb(c, max);
}

export function setUser(user: User | null): void {
  getIsolationScope().setUser(user);
}
export function setTag(key: string, value: string | number | boolean | null | undefined): void {
  getIsolationScope().setTag(key, value);
}
export function setTags(tags: Record<string, string | number | boolean>): void {
  getIsolationScope().setTags(tags);
}
export function setExtra(key: string, value: unknown): void {
  getIsolationScope().setExtra(key, value);
}
export function setExtras(extras: Record<string, unknown>): void {
  getIsolationScope().setExtras(extras);
}
export function setContext(name: string, context: Record<string, unknown> | null): void {
  getIsolationScope().setContext(name, context);
}

/** Runs cb with a fork of the current scope; changes to it stay inside. */
export function withScope<T>(cb: (scope: Scope) => T): T {
  return getCarrier().strategy.withScope(cb);
}

/** Runs cb with a fork of the isolation scope (servers: one per request). */
export function withIsolationScope<T>(cb: (scope: Scope) => T): T {
  return getCarrier().strategy.withIsolationScope(cb);
}

export { getCurrentScope, getGlobalScope, getIsolationScope };

export function lastEventId(): string | undefined {
  return getIsolationScope().lastEventId;
}

export function flush(timeoutMs?: number): Promise<boolean> {
  return getClient()?.flush(timeoutMs) ?? Promise.resolve(true);
}

export function close(timeoutMs?: number): Promise<boolean> {
  return getClient()?.close(timeoutMs) ?? Promise.resolve(true);
}

export function isEnabled(): boolean {
  return !!getClient()?.isEnabled();
}

// ─── Crons ──────────────────────────────────────────────────────────────────

export function captureCheckIn(checkIn: CheckIn, config?: MonitorConfig): string {
  return getClient()?.captureCheckIn(checkIn, config) ?? "";
}

/**
 * Wraps a scheduled job: an in_progress check-in when it starts, ok or error with the duration when it ends.
 * config creates or updates the monitor (schedule, margins) from code.
 */
export function withMonitor<T>(monitorSlug: string, job: () => T, config?: MonitorConfig): T {
  const checkInId = uuid4();
  const started = timestampInSeconds();
  captureCheckIn({ monitorSlug, status: "in_progress", checkInId }, config);
  const done = (status: "ok" | "error") =>
    captureCheckIn({ monitorSlug, status, checkInId, duration: Math.max(0, timestampInSeconds() - started) }, config);
  return withIsolationScope(() => {
    let r: T;
    try {
      r = job();
    } catch (e) {
      done("error");
      throw e;
    }
    if (r && typeof (r as { then?: unknown }).then === "function") {
      return (r as unknown as Promise<unknown>).then(
        (v) => {
          done("ok");
          return v;
        },
        (e) => {
          done("error");
          throw e;
        },
      ) as unknown as T;
    }
    done("ok");
    return r;
  });
}

// ─── Logs ───────────────────────────────────────────────────────────────────

type LogFn = (message: string | ReturnType<typeof fmt>, attributes?: Record<string, unknown>) => void;

/** A template literal tag that keeps the template and its values as log attributes: logger.fmt`order ${id} paid`. */
export function fmt(strings: TemplateStringsArray, ...values: unknown[]): { message: string; template: string; params: unknown[] } {
  let message = "";
  let template = "";
  strings.forEach((s, i) => {
    message += s;
    template += s;
    if (i < values.length) {
      message += String(values[i]);
      template += "%s";
    }
  });
  return { message, template, params: values };
}

function logFn(level: Parameters<Client["captureLog"]>[0]): LogFn {
  return (m, attributes) => {
    const client = getClient();
    if (!client) return;
    if (typeof m === "string") client.captureLog(level, m, attributes);
    else client.captureLog(level, m.message, attributes, { template: m.template, params: m.params });
  };
}

export const logger: { trace: LogFn; debug: LogFn; info: LogFn; warn: LogFn; error: LogFn; fatal: LogFn; fmt: typeof fmt } = {
  trace: logFn("trace"),
  debug: logFn("debug"),
  info: logFn("info"),
  warn: logFn("warn"),
  error: logFn("error"),
  fatal: logFn("fatal"),
  fmt,
};

// ─── Metrics ────────────────────────────────────────────────────────────────

interface MetricOptions {
  unit?: string;
  attributes?: Record<string, unknown>;
}

export const metrics = {
  /** Adds to a counter (default 1). */
  count(name: string, value = 1, options?: MetricOptions): void {
    getClient()?.captureMetric("counter", name, value, options);
  },
  /** Records the current value of something (queue length, memory). */
  gauge(name: string, value: number, options?: MetricOptions): void {
    getClient()?.captureMetric("gauge", name, value, options);
  },
  /** Records one measurement of a distribution (latency, size); the panel shows percentiles. */
  distribution(name: string, value: number, options?: MetricOptions): void {
    getClient()?.captureMetric("distribution", name, value, options);
  },
};
