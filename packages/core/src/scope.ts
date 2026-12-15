// Scope: the data attached to events captured while it is current (user, tags, contexts, breadcrumbs, the trace).
//
// Three scopes apply to every event, merged in this order (later wins): the global scope (process/page-wide),
// the isolation scope (one per request in servers, one per page in browsers) and the current scope (withScope).

import type { Attachment, Breadcrumb, Contexts, Event, EventHint, SeverityLevel, User } from "./types.js";
import { randomHex, timestampInSeconds, uuid4 } from "./utils.js";

export type EventProcessor = (event: Event, hint: EventHint) => Event | null | PromiseLike<Event | null>;

/** The trace an event belongs to when no span is active (PROTOCOL.md §9). */
export interface PropagationContext {
  traceId: string;
  /** The span id the next outgoing request continues from when no span is active. */
  spanId: string;
  parentSpanId?: string;
  sampled?: boolean;
  sampleRate?: number;
  /** Baggage values received from upstream, kept as they came. */
  dsc?: Record<string, string>;
}

export function newPropagationContext(): PropagationContext {
  return { traceId: uuid4(), spanId: randomHex(16) };
}

export const DEFAULT_MAX_BREADCRUMBS = 100;

export class Scope {
  user: User | undefined;
  tags: Record<string, string> = {};
  extra: Record<string, unknown> = {};
  contexts: Contexts = {};
  level: SeverityLevel | undefined;
  fingerprint: string[] | undefined;
  transactionName: string | undefined;
  breadcrumbs: Breadcrumb[] = [];
  attachments: Attachment[] = [];
  processors: EventProcessor[] = [];
  propagationContext: PropagationContext = newPropagationContext();
  /** The active span (tracing/span.ts); untyped here to keep the scope free of tracing imports. */
  span: unknown;
  /** The request data of the current request (servers). */
  request: Event["request"];
  /** The session of this scope (release health). */
  session: unknown;
  lastEventId: string | undefined;

  clone(): Scope {
    const s = new Scope();
    s.user = this.user ? { ...this.user } : undefined;
    s.tags = { ...this.tags };
    s.extra = { ...this.extra };
    s.contexts = { ...this.contexts };
    s.level = this.level;
    s.fingerprint = this.fingerprint ? [...this.fingerprint] : undefined;
    s.transactionName = this.transactionName;
    s.breadcrumbs = [...this.breadcrumbs];
    s.attachments = [...this.attachments];
    s.processors = [...this.processors];
    s.propagationContext = { ...this.propagationContext };
    s.span = this.span;
    s.request = this.request;
    s.session = this.session;
    s.lastEventId = this.lastEventId;
    return s;
  }

  setUser(user: User | null): this {
    this.user = user ?? undefined;
    return this;
  }
  setTag(key: string, value: string | number | boolean | null | undefined): this {
    if (value === null || value === undefined) delete this.tags[key];
    else this.tags[key] = String(value);
    return this;
  }
  setTags(tags: Record<string, string | number | boolean>): this {
    for (const [k, v] of Object.entries(tags)) this.setTag(k, v);
    return this;
  }
  setExtra(key: string, value: unknown): this {
    this.extra[key] = value;
    return this;
  }
  setExtras(extras: Record<string, unknown>): this {
    Object.assign(this.extra, extras);
    return this;
  }
  setContext(name: string, context: Record<string, unknown> | null): this {
    if (context === null) delete this.contexts[name];
    else this.contexts[name] = context;
    return this;
  }
  setLevel(level: SeverityLevel): this {
    this.level = level;
    return this;
  }
  setFingerprint(fingerprint: string[]): this {
    this.fingerprint = fingerprint;
    return this;
  }
  setTransactionName(name: string | undefined): this {
    this.transactionName = name;
    return this;
  }
  addBreadcrumb(crumb: Breadcrumb, max = DEFAULT_MAX_BREADCRUMBS): this {
    if (max <= 0) return this;
    this.breadcrumbs.push({ timestamp: timestampInSeconds(), ...crumb });
    if (this.breadcrumbs.length > max) this.breadcrumbs.splice(0, this.breadcrumbs.length - max);
    return this;
  }
  clearBreadcrumbs(): this {
    this.breadcrumbs = [];
    return this;
  }
  addAttachment(a: Attachment): this {
    this.attachments.push(a);
    return this;
  }
  clearAttachments(): this {
    this.attachments = [];
    return this;
  }
  addEventProcessor(p: EventProcessor): this {
    this.processors.push(p);
    return this;
  }
  setPropagationContext(ctx: PropagationContext): this {
    this.propagationContext = ctx;
    return this;
  }
  clear(): this {
    this.user = undefined;
    this.tags = {};
    this.extra = {};
    this.contexts = {};
    this.level = undefined;
    this.fingerprint = undefined;
    this.transactionName = undefined;
    this.breadcrumbs = [];
    this.attachments = [];
    this.processors = [];
    this.propagationContext = newPropagationContext();
    this.span = undefined;
    this.request = undefined;
    return this;
  }

  /** Copies this scope's data onto an event; values already on the event win, except breadcrumbs which merge. */
  applyTo(event: Event, maxBreadcrumbs: number): void {
    if (this.user && Object.keys(this.user).length) event.user = { ...this.user, ...event.user };
    if (Object.keys(this.tags).length) event.tags = { ...this.tags, ...event.tags };
    if (Object.keys(this.extra).length) event.extra = { ...this.extra, ...event.extra };
    if (Object.keys(this.contexts).length) event.contexts = { ...this.contexts, ...event.contexts };
    if (this.level) event.level = this.level;
    if (this.fingerprint && !event.fingerprint) event.fingerprint = this.fingerprint;
    if (this.transactionName && !event.transaction && event.type !== "transaction") event.transaction = this.transactionName;
    if (this.request && !event.request) event.request = this.request;
    if (event.type !== "transaction" && this.breadcrumbs.length) {
      const all = [...(event.breadcrumbs?.values ?? []), ...this.breadcrumbs];
      all.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
      event.breadcrumbs = { values: all.slice(-maxBreadcrumbs) };
    }
  }
}

/** One scope with the data of several, in order (later wins). */
export function mergeScopes(scopes: Scope[]): Scope {
  const out = new Scope();
  for (const s of scopes) {
    if (s.user) out.user = { ...out.user, ...s.user };
    Object.assign(out.tags, s.tags);
    Object.assign(out.extra, s.extra);
    Object.assign(out.contexts, s.contexts);
    if (s.level) out.level = s.level;
    if (s.fingerprint) out.fingerprint = s.fingerprint;
    if (s.transactionName) out.transactionName = s.transactionName;
    if (s.request) out.request = s.request;
    out.breadcrumbs.push(...s.breadcrumbs);
    out.attachments.push(...s.attachments);
    out.processors.push(...s.processors);
    if (s.span) out.span = s.span;
  }
  return out;
}
