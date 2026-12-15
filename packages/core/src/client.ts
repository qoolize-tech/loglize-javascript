// The client: options, integrations, event preparation, filtering, sampling and sending.

import { getCarrier, getCurrentScope, getGlobalScope, getIsolationScope } from "./carrier.js";
import { authHeader, dsnToString, parseDsn, type Dsn } from "./dsn.js";
import { createEnvelope, itemCategory } from "./envelope.js";
import { eventFromException, eventFromMessage } from "./eventbuilder.js";
import { mergeScopes, type Scope } from "./scope.js";
import { SAMPLE_RATE_ATTR, type Span, type SpanOwner } from "./tracing/span.js";
import type { DiscardReason, Transport } from "./transport.js";
import type {
  Breadcrumb,
  CheckIn,
  DataCategory,
  DebugImage,
  DynamicSamplingContext,
  Envelope,
  EnvelopeItem,
  Event,
  EventHint,
  FeedbackInput,
  LogItem,
  LogLevel,
  MetricItem,
  MonitorConfig,
  SdkInfo,
  SessionJSON,
  SeverityLevel,
  StackFrame,
} from "./types.js";
import { GLOBAL, matchesAny, normalize, safe, timestampInSeconds, typedAttributes, uuid4 } from "./utils.js";
import { SDK_VERSION } from "./version.js";

export interface Integration {
  name: string;
  /** Once per process/page, whatever the number of clients (patching globals). */
  setupOnce?(): void;
  /** Once per client. */
  setup?(client: Client): void;
  afterAllSetup?(client: Client): void;
  /** Changes or drops (null) an event before beforeSend. */
  processEvent?(event: Event, hint: EventHint, client: Client): Event | null | PromiseLike<Event | null>;
}

export interface SamplingContext {
  name: string;
  attributes?: Record<string, unknown>;
  parentSampled?: boolean;
  /** Platform data, e.g. the incoming request on servers. */
  [key: string]: unknown;
}

export interface ClientOptions {
  /** Where events go; without it the SDK does nothing. Also read from LOGLIZE_DSN on servers. */
  dsn?: string;
  release?: string;
  dist?: string;
  environment?: string;
  serverName?: string;
  /** Logs what the SDK does to the console. */
  debug?: boolean;
  /** false turns the SDK off without removing it. */
  enabled?: boolean;
  /** Share of error events sent (0..1). Default 1. */
  sampleRate?: number;
  /** Share of traces recorded (0..1). Tracing is off when neither this nor tracesSampler is set. */
  tracesSampleRate?: number;
  tracesSampler?: (ctx: SamplingContext) => number | boolean;
  /** Hosts or URLs that get traceparent/baggage on outgoing requests. Default: same origin (browser), all (servers). */
  tracePropagationTargets?: (string | RegExp)[];
  maxBreadcrumbs?: number;
  /** Adds the call site's stack to captureMessage events. */
  attachStacktrace?: boolean;
  /** Sends IP addresses, cookies and user data the SDK finds itself. Off by default. */
  sendDefaultPii?: boolean;
  ignoreErrors?: (string | RegExp)[];
  ignoreTransactions?: (string | RegExp)[];
  /** Drops errors whose top frame comes from these URLs (browser extensions, third-party scripts). */
  denyUrls?: (string | RegExp)[];
  /** Keeps only errors whose top frame comes from these URLs. */
  allowUrls?: (string | RegExp)[];
  beforeSend?: (event: Event, hint: EventHint) => Event | null | PromiseLike<Event | null>;
  beforeSendTransaction?: (event: Event, hint: EventHint) => Event | null | PromiseLike<Event | null>;
  beforeBreadcrumb?: (crumb: Breadcrumb, hint?: Record<string, unknown>) => Breadcrumb | null;
  /** Sends Loglize.logger.* lines. */
  enableLogs?: boolean;
  beforeSendLog?: (log: LogItem) => LogItem | null;
  /** Depth of extra data, contexts and breadcrumb data in events. Default 3. */
  normalizeDepth?: number;
  /** Counts dropped events and sends the counts (Stats). Default true. */
  sendClientReports?: boolean;
  /** Release health sessions. Default true. */
  autoSessionTracking?: boolean;
  /** A same-origin URL that forwards envelopes to Loglize (avoids ad blockers). */
  tunnel?: string;
  integrations?: Integration[] | ((defaults: Integration[]) => Integration[]);
  /** false: none of the platform's default integrations. */
  defaultIntegrations?: Integration[] | false;
  transport?: (options: TransportFactoryOptions) => Transport;
  /** Platform packages set these. */
  _sdk?: SdkInfo;
  _platform?: string;
  _defaultIntegrations?: Integration[];
}

export interface TransportFactoryOptions {
  dsn: Dsn;
  url: string;
  headers: Record<string, string>;
  tunnel?: string;
  recordDropped: (reason: DiscardReason, category: DataCategory, quantity: number) => void;
  debugLog: (msg: string) => void;
}

type HookMap = {
  spanStart: (span: Span) => void;
  spanEnd: (span: Span) => void;
  beforeSendEvent: (event: Event, hint: EventHint) => void;
  afterSendEvent: (event: Event) => void;
  beforeEnvelope: (env: Envelope) => void;
  flush: () => void;
  close: () => void;
};

const LOG_BUFFER = 100;
const LOG_FLUSH_MS = 5_000;
const METRIC_BUFFER = 1000;
const REPORT_INTERVAL_MS = 60_000;

export const SEVERITY: Record<LogLevel, number> = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 };

function unrefTimer(t: unknown): void {
  (t as { unref?: () => void })?.unref?.();
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => unrefTimer(setTimeout(r, Math.max(0, ms))));
}

export class Client implements SpanOwner {
  readonly options: ClientOptions;
  readonly dsn: Dsn | undefined;
  readonly sdk: SdkInfo;
  private transport: Transport | undefined;
  private integrations = new Map<string, Integration>();
  private hooks: { [K in keyof HookMap]?: HookMap[K][] } = {};
  private dropped = new Map<string, number>();
  private logs: LogItem[] = [];
  private metrics: MetricItem[] = [];
  private logTimer: unknown;
  private reportTimer: unknown;
  private lastEvent: Event | undefined;
  private closed = false;
  /** Events being prepared (scopes, processors, beforeSend) that have not reached the transport yet. */
  private pending = new Set<Promise<void>>();

  constructor(options: ClientOptions) {
    this.options = { environment: "production", sampleRate: 1, maxBreadcrumbs: 100, normalizeDepth: 3, sendClientReports: true, ...options };
    this.sdk = options._sdk ?? { name: "loglize.javascript.core", version: SDK_VERSION };
    if (options.dsn) {
      this.dsn = parseDsn(options.dsn);
      if (!this.dsn) this.log(`Invalid DSN: ${options.dsn}`);
    }
    if (this.dsn && options.transport) {
      this.transport = options.transport({
        dsn: this.dsn,
        url: options.tunnel ?? `${this.dsn.protocol}://${this.dsn.host}${this.dsn.port ? `:${this.dsn.port}` : ""}${this.dsn.path ? `/${this.dsn.path}` : ""}/api/${this.dsn.projectId}/envelope/`,
        headers: { "Content-Type": "application/x-loglize-envelope", "X-Loglize-Auth": authHeader(this.dsn, `${this.sdk.name}/${this.sdk.version}`) },
        tunnel: options.tunnel,
        recordDropped: (r, c, q) => this.recordDropped(r, c, q),
        debugLog: (m) => this.log(m),
      });
    }
    if (this.options.sendClientReports) {
      this.reportTimer = setInterval(() => this.sendClientReports(), REPORT_INTERVAL_MS);
      unrefTimer(this.reportTimer);
    }
  }

  // ─── Setup ─────────────────────────────────────────────────────────────────

  isEnabled(): boolean {
    return this.options.enabled !== false && !!this.transport && !this.closed;
  }

  /** Whether spans are recorded (a sample rate or sampler is set). */
  tracingEnabled(): boolean {
    return typeof this.options.tracesSampleRate === "number" || typeof this.options.tracesSampler === "function";
  }

  setupIntegrations(): void {
    const stash = getCarrier().stash;
    const installed = (stash.installedIntegrations ??= new Set<string>()) as Set<string>;
    const defaults = this.options.defaultIntegrations === false ? [] : (this.options.defaultIntegrations ?? this.options._defaultIntegrations ?? []);
    const user = this.options.integrations;
    const list = typeof user === "function" ? user(defaults) : [...defaults, ...(user ?? [])];
    // Later ones with the same name replace earlier ones (a user's configured integration over the default).
    for (const i of list) this.integrations.set(i.name, i);
    for (const i of this.integrations.values()) {
      if (i.setupOnce && !installed.has(i.name)) {
        installed.add(i.name);
        safe(() => i.setupOnce!());
      }
      safe(() => i.setup?.(this));
    }
    for (const i of this.integrations.values()) safe(() => i.afterAllSetup?.(this));
    this.sdk.integrations = [...this.integrations.keys()];
  }

  getIntegration<T extends Integration>(name: string): T | undefined {
    return this.integrations.get(name) as T | undefined;
  }

  addIntegration(i: Integration): void {
    this.integrations.set(i.name, i);
    const installed = (getCarrier().stash.installedIntegrations ??= new Set<string>()) as Set<string>;
    if (i.setupOnce && !installed.has(i.name)) {
      installed.add(i.name);
      safe(() => i.setupOnce!());
    }
    safe(() => i.setup?.(this));
    safe(() => i.afterAllSetup?.(this));
  }

  on<K extends keyof HookMap>(hook: K, cb: HookMap[K]): () => void {
    const list = (this.hooks[hook] ??= []) as HookMap[K][];
    list.push(cb);
    return () => {
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  }

  emit<K extends keyof HookMap>(hook: K, ...args: Parameters<HookMap[K]>): void {
    for (const cb of (this.hooks[hook] ?? []) as ((...a: Parameters<HookMap[K]>) => void)[]) safe(() => cb(...args));
  }

  log(msg: string): void {
    if (this.options.debug) (GLOBAL.console as Console | undefined)?.warn?.(`[Loglize] ${msg}`);
  }

  // ─── Capture ───────────────────────────────────────────────────────────────

  captureException(exception: unknown, hint: EventHint = {}, scope?: Scope): string {
    const eventId = uuid4();
    const event = eventFromException(exception, hint);
    event.event_id = eventId;
    void this.processAndSend(event, { originalException: exception, ...hint }, scope);
    return eventId;
  }

  captureMessage(message: string, level: SeverityLevel = "info", hint: EventHint = {}, scope?: Scope): string {
    const eventId = uuid4();
    const event = eventFromMessage(message, level, hint, !!this.options.attachStacktrace);
    event.event_id = eventId;
    void this.processAndSend(event, hint, scope);
    return eventId;
  }

  captureEvent(event: Event, hint: EventHint = {}, scope?: Scope): string {
    const eventId = event.event_id ?? uuid4();
    void this.processAndSend({ ...event, event_id: eventId }, hint, scope);
    return eventId;
  }

  /** Sends a finished root span as a transaction. */
  captureTransaction(root: Span): void {
    if (!root.sampled || !this.isEnabled()) return;
    if (matchesAny(root.name, this.options.ignoreTransactions)) {
      this.recordDropped("event_processor", "transaction", 1 + root.finished.length);
      return;
    }
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(root.attributes)) if (v !== undefined) data[k] = v;
    const event: Event = {
      type: "transaction",
      event_id: root.eventId,
      transaction: root.name,
      start_timestamp: root.startTime,
      timestamp: root.endTime ?? timestampInSeconds(),
      contexts: {
        trace: {
          trace_id: root.traceId,
          span_id: root.spanId,
          ...(root.parentSpanId ? { parent_span_id: root.parentSpanId } : {}),
          op: root.op,
          status: root.status ?? "ok",
          origin: root.origin,
          data,
        },
      },
      spans: root.finished.map((s) => s.toJSON()),
    };
    if (Object.keys(root.measurements).length) event.measurements = { ...root.measurements };
    void this.processAndSend(event, {}, undefined, root.scopes, root);
  }

  captureCheckIn(checkIn: CheckIn, config?: MonitorConfig, scope?: Scope): string {
    const id = checkIn.checkInId ?? uuid4();
    if (!this.isEnabled()) return id;
    const payload: Record<string, unknown> = {
      check_in_id: id,
      monitor_slug: checkIn.monitorSlug,
      status: checkIn.status,
      environment: this.options.environment,
    };
    if (this.options.release) payload.release = this.options.release;
    if (checkIn.duration !== undefined) payload.duration = checkIn.duration;
    if (config) {
      payload.monitor_config = {
        schedule: config.schedule,
        ...(config.checkinMargin !== undefined ? { checkin_margin: config.checkinMargin } : {}),
        ...(config.maxRuntime !== undefined ? { max_runtime: config.maxRuntime } : {}),
        ...(config.timezone ? { timezone: config.timezone } : {}),
        ...(config.failureIssueThreshold ? { failure_issue_threshold: config.failureIssueThreshold } : {}),
        ...(config.recoveryThreshold ? { recovery_threshold: config.recoveryThreshold } : {}),
      };
    }
    const trace = this.traceContext(scope);
    if (trace) payload.contexts = { trace: { trace_id: trace.traceId, span_id: trace.spanId } };
    this.sendEnvelope(createEnvelope(this.envelopeHeader(), [[{ type: "check_in" }, payload]]));
    return id;
  }

  captureFeedback(fb: FeedbackInput, scope?: Scope): string {
    const eventId = uuid4();
    const event: Event = {
      type: "feedback",
      event_id: eventId,
      level: "info",
      contexts: {
        feedback: {
          message: fb.message,
          ...(fb.name ? { name: fb.name } : {}),
          ...(fb.email ? { contact_email: fb.email } : {}),
          ...(fb.url ? { url: fb.url } : {}),
          ...(fb.associatedEventId ? { associated_event_id: fb.associatedEventId } : {}),
          source: fb.source ?? "api",
        },
      },
      tags: fb.tags,
    };
    void this.processAndSend(event, {}, scope);
    return eventId;
  }

  /** Release health: one session update (browsers, mobile). */
  captureSession(session: SessionJSON): void {
    if (!this.isEnabled() || !this.options.release) return;
    this.sendEnvelope(createEnvelope(this.envelopeHeader(), [[{ type: "session" }, session]]));
  }

  /** Release health: per-minute counts (servers). */
  captureSessionAggregates(aggregates: { started: string; exited?: number; errored?: number; crashed?: number }[]): void {
    if (!this.isEnabled() || !this.options.release || !aggregates.length) return;
    this.sendEnvelope(
      createEnvelope(this.envelopeHeader(), [[{ type: "sessions" }, { aggregates, attrs: { release: this.options.release, environment: this.options.environment } }]]),
    );
  }

  captureLog(level: LogLevel, message: string, attributes?: Record<string, unknown>, template?: { template: string; params: unknown[] }): void {
    if (!this.isEnabled() || !this.options.enableLogs) return;
    const trace = this.traceContext();
    const attrs: Record<string, unknown> = {
      ...this.commonAttributes(),
      ...collectScopeAttributes(),
      ...attributes,
    };
    if (template) {
      attrs["loglize.message.template"] = template.template;
      template.params.forEach((p, i) => (attrs[`loglize.message.parameter.${i}`] = p));
    }
    let item: LogItem | null = {
      timestamp: timestampInSeconds(),
      level,
      body: message,
      severity_number: SEVERITY[level],
      attributes: typedAttributes(attrs),
      ...(trace ? { trace_id: trace.traceId, span_id: trace.spanId } : {}),
    };
    if (this.options.beforeSendLog) item = safe(() => this.options.beforeSendLog!(item!)) ?? null;
    if (!item) return;
    this.logs.push(item);
    if (this.logs.length >= LOG_BUFFER) this.flushLogs();
    else if (!this.logTimer) {
      this.logTimer = setTimeout(() => this.flushLogs(), LOG_FLUSH_MS);
      unrefTimer(this.logTimer);
    }
  }

  captureMetric(type: MetricItem["type"], name: string, value: number, options: { unit?: string; attributes?: Record<string, unknown> } = {}): void {
    if (!this.isEnabled() || !Number.isFinite(value)) return;
    const trace = this.traceContext();
    this.metrics.push({
      timestamp: timestampInSeconds(),
      name,
      type,
      value,
      ...(options.unit ? { unit: options.unit } : {}),
      ...(trace ? { trace_id: trace.traceId, span_id: trace.spanId } : {}),
      attributes: typedAttributes({ ...this.commonAttributes(), ...options.attributes }),
    });
    if (this.metrics.length >= METRIC_BUFFER) this.flushMetrics();
    else if (!this.logTimer) {
      this.logTimer = setTimeout(() => this.flushLogs(), LOG_FLUSH_MS);
      unrefTimer(this.logTimer);
    }
  }

  private commonAttributes(): Record<string, unknown> {
    const a: Record<string, unknown> = { "loglize.sdk.name": this.sdk.name, "loglize.sdk.version": this.sdk.version };
    if (this.options.release) a["loglize.release"] = this.options.release;
    if (this.options.environment) a["loglize.environment"] = this.options.environment;
    if (this.options.serverName) a["server.address"] = this.options.serverName;
    return a;
  }

  private flushLogs(): void {
    if (this.logTimer) {
      clearTimeout(this.logTimer as ReturnType<typeof setTimeout>);
      this.logTimer = undefined;
    }
    if (this.logs.length) {
      const items = this.logs;
      this.logs = [];
      this.sendEnvelope(createEnvelope(this.envelopeHeader(), [[{ type: "log", item_count: items.length, content_type: "application/json" }, { items }]]));
    }
    this.flushMetrics();
  }

  private flushMetrics(): void {
    if (!this.metrics.length) return;
    const items = this.metrics;
    this.metrics = [];
    this.sendEnvelope(createEnvelope(this.envelopeHeader(), [[{ type: "trace_metric", item_count: items.length, content_type: "application/json" }, { items }]]));
  }

  // ─── Preparation ───────────────────────────────────────────────────────────

  /** Applies options, scopes, trace context, debug ids and processors. */
  async prepareEvent(event: Event, hint: EventHint, scope?: Scope, scopes?: { scope: Scope; isolationScope: Scope }): Promise<Event | null> {
    const o = this.options;
    const isTx = event.type === "transaction";
    event.event_id ??= uuid4();
    event.timestamp ??= timestampInSeconds();
    event.platform ??= o._platform ?? "javascript";
    event.level ??= isTx ? undefined : "error";
    if (o.release && !event.release) event.release = o.release;
    if (o.dist && !event.dist) event.dist = o.dist;
    if (o.environment && !event.environment) event.environment = o.environment;
    if (o.serverName && !event.server_name) event.server_name = o.serverName;
    event.sdk = { ...this.sdk, ...event.sdk };

    const iso = scopes?.isolationScope ?? getIsolationScope();
    const cur = scopes?.scope ?? getCurrentScope();
    const merged = mergeScopes([getGlobalScope(), iso, cur, ...(scope ? [scope] : [])]);
    merged.applyTo(event, o.maxBreadcrumbs ?? 100);
    if (hint.attachments) merged.attachments.push(...hint.attachments);
    hint.attachments = merged.attachments;

    if (!isTx && !event.contexts?.trace) {
      const t = this.traceContext(cur, iso);
      if (t) event.contexts = { ...event.contexts, trace: { trace_id: t.traceId, span_id: t.spanId, ...(t.parentSpanId ? { parent_span_id: t.parentSpanId } : {}) } };
    }
    if (!isTx) this.addDebugMeta(event);
    cur.lastEventId = event.event_id;
    iso.lastEventId = event.event_id;

    let out: Event | null = event;
    for (const i of this.integrations.values()) {
      if (!out || !i.processEvent) continue;
      try {
        out = await i.processEvent(out, hint, this);
      } catch (e) {
        this.log(`integration ${i.name} failed: ${String(e)}`);
      }
      if (!out) this.log(`event dropped by integration ${i.name}`);
    }
    for (const p of merged.processors) {
      if (!out) break;
      try {
        out = await p(out, hint);
      } catch (e) {
        this.log(`event processor failed: ${String(e)}`);
      }
    }
    if (!out) return null;
    const depth = o.normalizeDepth ?? 3;
    if (out.extra) out.extra = normalize(out.extra, depth) as Record<string, unknown>;
    if (out.contexts) out.contexts = normalize(out.contexts, depth + 1) as Event["contexts"];
    if (out.user) out.user = normalize(out.user, depth) as Event["user"];
    if (out.breadcrumbs) for (const b of out.breadcrumbs.values) if (b.data) b.data = normalize(b.data, depth) as Record<string, unknown>;
    if (out.spans) for (const s of out.spans) if (s.data) s.data = normalize(s.data, depth) as Record<string, unknown>;
    return out;
  }

  private processAndSend(event: Event, hint: EventHint, scope?: Scope, scopes?: { scope: Scope; isolationScope: Scope }, root?: Span): Promise<void> {
    const p = this.doProcessAndSend(event, hint, scope, scopes, root);
    this.pending.add(p);
    const done = () => this.pending.delete(p);
    p.then(done, done);
    return p;
  }

  private async doProcessAndSend(event: Event, hint: EventHint, scope?: Scope, scopes?: { scope: Scope; isolationScope: Scope }, root?: Span): Promise<void> {
    if (!this.isEnabled()) return;
    const isTx = event.type === "transaction";
    const category: DataCategory = isTx ? "transaction" : event.type === "feedback" ? "feedback" : "error";
    const spanCount = isTx ? (event.spans?.length ?? 0) + 1 : 1;
    if (!isTx && event.type !== "feedback") {
      const rate = this.options.sampleRate ?? 1;
      if (rate < 1 && Math.random() >= rate) {
        this.recordDropped("sample_rate", "error", 1);
        return;
      }
      if (this.isIgnored(event)) {
        this.recordDropped("event_processor", "error", 1);
        return;
      }
    }
    let prepared: Event | null;
    try {
      prepared = await this.prepareEvent(event, hint, scope, scopes);
    } catch (e) {
      this.log(`could not prepare event: ${String(e)}`);
      return;
    }
    if (!prepared) {
      this.recordDropped("event_processor", category, spanCount);
      return;
    }
    if (!isTx && event.type !== "feedback" && this.isDuplicate(prepared)) {
      this.recordDropped("event_processor", "error", 1);
      return;
    }
    const before = isTx ? this.options.beforeSendTransaction : event.type === "feedback" ? undefined : this.options.beforeSend;
    if (before) {
      try {
        prepared = await before(prepared, hint);
      } catch (e) {
        this.log(`beforeSend threw: ${String(e)}`);
      }
      if (!prepared) {
        this.recordDropped("before_send", category, spanCount);
        return;
      }
    }
    this.emit("beforeSendEvent", prepared, hint);
    if (prepared.exception?.values) for (const ex of prepared.exception.values) for (const f of ex.stacktrace?.frames ?? []) delete f.debug_id;
    const items: EnvelopeItem[] = [[{ type: isTx ? "transaction" : event.type === "feedback" ? "feedback" : "event" }, prepared]];
    for (const a of hint.attachments ?? []) {
      items.push([{ type: "attachment", filename: a.filename, ...(a.contentType ? { content_type: a.contentType } : {}) }, typeof a.data === "string" ? a.data : a.data]);
    }
    const header = this.envelopeHeader(prepared.event_id);
    const dsc = root ? this.dscOf(root) : this.dscForEvent(prepared);
    if (dsc) header.trace = dsc;
    this.sendEnvelope(createEnvelope(header, items));
    if (!isTx) this.lastEvent = prepared;
    this.emit("afterSendEvent", prepared);
  }

  private isIgnored(event: Event): boolean {
    const o = this.options;
    const values = event.exception?.values ?? [];
    const top = values[values.length - 1];
    const texts = [event.message?.formatted, top ? `${top.type}: ${top.value}` : undefined, top?.value].filter(Boolean) as string[];
    if (o.ignoreErrors && texts.some((t) => matchesAny(t, o.ignoreErrors))) return true;
    const frames = top?.stacktrace?.frames ?? [];
    const url = frames[frames.length - 1]?.filename;
    if (url && o.denyUrls && matchesAny(url, o.denyUrls)) return true;
    if (url && o.allowUrls?.length && !matchesAny(url, o.allowUrls)) return true;
    return false;
  }

  /** The same error captured twice in a row (an error rethrown and caught again) is sent once. */
  private isDuplicate(event: Event): boolean {
    const prev = this.lastEvent;
    if (!prev) return false;
    const sig = (e: Event) => {
      const ex = e.exception?.values;
      if (ex?.length) {
        const top = ex[ex.length - 1];
        const fr = (top.stacktrace?.frames ?? []).map((f) => `${f.filename}:${f.lineno}:${f.colno}:${f.function}`).join("|");
        return `ex:${top.type}:${top.value}:${fr}`;
      }
      return e.message ? `msg:${e.message.formatted}` : undefined;
    };
    const a = sig(prev);
    return !!a && a === sig(event) && (event.timestamp ?? 0) - (prev.timestamp ?? 0) < 1;
  }

  /** Debug ids of the files in the event's stack (the CLI writes them into built files, PROTOCOL.md §5). */
  private addDebugMeta(event: Event): void {
    const ids = debugIdsByFile();
    if (!ids.size) return;
    const images = new Map<string, DebugImage>();
    for (const ex of event.exception?.values ?? []) {
      for (const f of ex.stacktrace?.frames ?? []) {
        const id = f.filename ? ids.get(f.filename) : undefined;
        if (id && f.filename) images.set(f.filename, { type: "sourcemap", code_file: f.filename, debug_id: id });
      }
    }
    if (images.size) event.debug_meta = { images: [...(event.debug_meta?.images ?? []), ...images.values()] };
  }

  // ─── Tracing context ───────────────────────────────────────────────────────

  /** The trace of the active span, else of the isolation scope. */
  traceContext(cur?: Scope, iso?: Scope): { traceId: string; spanId: string; parentSpanId?: string; sampled?: boolean } | undefined {
    const span = (cur ?? getCurrentScope()).span as Span | undefined;
    if (span) return { traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, sampled: span.sampled };
    const p = (iso ?? getIsolationScope()).propagationContext;
    return { traceId: p.traceId, spanId: p.spanId, parentSpanId: p.parentSpanId, sampled: p.sampled };
  }

  /** The sampling context of a root span: frozen from upstream when it continued a trace. */
  dscOf(root: Span): DynamicSamplingContext | undefined {
    if (!this.dsn) return undefined;
    if (root.dsc?.trace_id) return { public_key: this.dsn.publicKey, ...root.dsc } as DynamicSamplingContext;
    const rate = root.attributes[SAMPLE_RATE_ATTR];
    const dsc: DynamicSamplingContext = { trace_id: root.traceId, public_key: this.dsn.publicKey, sampled: String(root.sampled) };
    if (this.options.release) dsc.release = this.options.release;
    if (this.options.environment) dsc.environment = this.options.environment;
    if (rate !== undefined) dsc.sample_rate = String(rate);
    if (root.name && root.attributes["loglize.source"] !== "url") dsc.transaction = root.name;
    return dsc;
  }

  private dscForEvent(event: Event): DynamicSamplingContext | undefined {
    const t = event.contexts?.trace;
    if (!t || !this.dsn) return undefined;
    const span = getCurrentScope().span as Span | undefined;
    if (span && span.traceId === t.trace_id) return this.dscOf(span.root);
    const p = getIsolationScope().propagationContext;
    if (p.dsc && p.traceId === t.trace_id) return { public_key: this.dsn.publicKey, ...p.dsc, trace_id: t.trace_id } as DynamicSamplingContext;
    const dsc: DynamicSamplingContext = { trace_id: t.trace_id, public_key: this.dsn.publicKey };
    if (this.options.release) dsc.release = this.options.release;
    if (this.options.environment) dsc.environment = this.options.environment;
    return dsc;
  }

  onSpanStart(span: Span): void {
    this.emit("spanStart", span);
  }

  onSpanEnd(span: Span): void {
    this.emit("spanEnd", span);
    if (span.isRoot()) this.captureTransaction(span);
  }

  // ─── Sending ───────────────────────────────────────────────────────────────

  envelopeHeader(eventId?: string): Envelope[0] {
    const h: Envelope[0] = { sent_at: new Date().toISOString(), sdk: { name: this.sdk.name, version: this.sdk.version } };
    if (eventId) h.event_id = eventId;
    if (this.options.tunnel && this.dsn) h.dsn = dsnToString(this.dsn);
    return h;
  }

  sendEnvelope(env: Envelope): PromiseLike<unknown> {
    if (!this.transport || this.options.enabled === false) return Promise.resolve();
    this.emit("beforeEnvelope", env);
    return this.transport.send(env);
  }

  recordDropped(reason: DiscardReason, category: DataCategory, quantity = 1): void {
    if (!this.options.sendClientReports || category === "internal") return;
    const k = `${reason}:${category}`;
    this.dropped.set(k, (this.dropped.get(k) ?? 0) + quantity);
  }

  private sendClientReports(): void {
    if (!this.dropped.size || !this.transport) return;
    const discarded_events = [...this.dropped].map(([k, quantity]) => {
      const [reason, category] = k.split(":");
      return { reason, category, quantity };
    });
    this.dropped.clear();
    void this.transport.send(createEnvelope(this.envelopeHeader(), [[{ type: "client_report" }, { timestamp: timestampInSeconds(), discarded_events }]]));
  }

  /** Sends what is buffered and waits for events being prepared and requests in flight (at most timeoutMs). */
  async flush(timeoutMs?: number): Promise<boolean> {
    const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
    if (this.pending.size) {
      const all = Promise.all([...this.pending]).then(() => true);
      const ok = deadline ? await Promise.race([all, delay(deadline - Date.now()).then(() => false)]) : await all;
      if (!ok) return false;
    }
    this.emit("flush");
    this.flushLogs();
    this.sendClientReports();
    if (!this.transport) return true;
    return this.transport.flush(deadline ? Math.max(1, deadline - Date.now()) : undefined);
  }

  /** Flushes, then turns the client off. */
  async close(timeoutMs?: number): Promise<boolean> {
    const ok = await this.flush(timeoutMs);
    this.emit("close");
    this.closed = true;
    if (this.reportTimer) clearInterval(this.reportTimer as ReturnType<typeof setInterval>);
    return ok;
  }

  get lastEventId(): string | undefined {
    return getIsolationScope().lastEventId;
  }

  /** Kept for itemCategory users that build envelopes themselves. */
  static categoryOf = itemCategory;
}

/** user.id / user.email from the scopes, for log attributes. */
function collectScopeAttributes(): Record<string, unknown> {
  const merged = mergeScopes([getGlobalScope(), getIsolationScope(), getCurrentScope()]);
  const out: Record<string, unknown> = {};
  if (merged.user?.id !== undefined) out["user.id"] = merged.user.id;
  if (merged.user?.email) out["user.email"] = merged.user.email;
  if (merged.user?.username) out["user.name"] = merged.user.username;
  return out;
}

// ─── Debug ids ───────────────────────────────────────────────────────────────

let debugIdCache: { size: number; map: Map<string, string> } | undefined;

/** filename -> debug id, from the map the CLI's snippet fills: stack string -> debug id. */
export function debugIdsByFile(): Map<string, string> {
  const raw = GLOBAL._loglizeDebugIds as Record<string, string> | undefined;
  if (!raw) return new Map();
  const keys = Object.keys(raw);
  if (debugIdCache && debugIdCache.size === keys.length) return debugIdCache.map;
  const map = new Map<string, string>();
  for (const stack of keys) {
    // The snippet's stack: its first frame is the snippet's own file.
    for (const line of stack.split("\n")) {
      const m = /(?:\(|@|at )((?:https?|file|app|webpack|blob):\/\/[^\s)]+?|\/[^\s)]+?|[A-Za-z]:\\[^\s)]+?):\d+:\d+\)?\s*$/.exec(line);
      if (m) {
        let f = m[1];
        if (f.startsWith("file://")) f = decodeURIComponent(f.slice(7));
        map.set(f, raw[stack]);
        break;
      }
    }
  }
  debugIdCache = { size: keys.length, map };
  return map;
}

/** Frames whose files have a debug id. Exposed for tests. */
export function framesWithDebugIds(frames: StackFrame[]): StackFrame[] {
  const ids = debugIdsByFile();
  return frames.map((f) => (f.filename && ids.has(f.filename) ? { ...f, debug_id: ids.get(f.filename) } : f));
}
