// Spans. A root span (segment) collects its finished descendants and is sent as a transaction when it ends
// (PROTOCOL.md §6).

import type { Scope } from "../scope.js";
import type { DynamicSamplingContext, Measurement, SpanJSON } from "../types.js";
import { randomHex, timestampInSeconds, uuid4 } from "../utils.js";

export type SpanStatus =
  | "ok"
  | "cancelled"
  | "unknown"
  | "invalid_argument"
  | "deadline_exceeded"
  | "not_found"
  | "already_exists"
  | "permission_denied"
  | "resource_exhausted"
  | "failed_precondition"
  | "aborted"
  | "out_of_range"
  | "unimplemented"
  | "internal_error"
  | "unavailable"
  | "data_loss"
  | "unauthenticated"
  | "error";

export type SpanAttributeValue = string | number | boolean | string[] | number[] | boolean[] | undefined;
export type SpanAttributes = Record<string, SpanAttributeValue>;

/** Sample rate key on the root span (the worker extrapolates counts from it). */
export const SAMPLE_RATE_ATTR = "loglize.sample_rate";
export const MAX_SPANS = 1000;

export interface SpanOwner {
  onSpanStart(span: Span): void;
  onSpanEnd(span: Span): void;
}

export interface SpanInit {
  name: string;
  op?: string;
  attributes?: SpanAttributes;
  startTime?: number;
  traceId: string;
  parentSpanId?: string;
  parent?: Span;
  sampled: boolean;
  sampleRate?: number;
  origin?: string;
  /** Scopes when the root span started (for the transaction's tags, user, contexts). */
  scopes?: { scope: Scope; isolationScope: Scope };
  /** Frozen sampling context received from upstream. */
  dsc?: Partial<DynamicSamplingContext>;
  owner?: SpanOwner;
}

/** HTTP status code to span status. */
export function statusFromHttp(code: number): SpanStatus {
  if (code < 400 && code >= 100) return "ok";
  switch (code) {
    case 400:
      return "invalid_argument";
    case 401:
      return "unauthenticated";
    case 403:
      return "permission_denied";
    case 404:
      return "not_found";
    case 409:
      return "already_exists";
    case 413:
      return "failed_precondition";
    case 429:
      return "resource_exhausted";
    case 499:
      return "cancelled";
    case 501:
      return "unimplemented";
    case 503:
      return "unavailable";
    case 504:
      return "deadline_exceeded";
  }
  return code >= 500 ? "internal_error" : "invalid_argument";
}

export class Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly sampled: boolean;
  readonly sampleRate: number | undefined;
  readonly root: Span;
  readonly startTime: number;
  readonly scopes: SpanInit["scopes"];
  readonly dsc: Partial<DynamicSamplingContext> | undefined;
  name: string;
  op: string | undefined;
  origin: string;
  attributes: SpanAttributes;
  status: SpanStatus | undefined;
  endTime: number | undefined;
  measurements: Record<string, Measurement> = {};
  /** Root only: the finished spans of this segment. */
  finished: Span[] = [];
  /** Root only: a unique event id for the transaction. */
  readonly eventId: string;
  private readonly owner: SpanOwner | undefined;

  constructor(init: SpanInit) {
    this.traceId = init.traceId;
    this.spanId = randomHex(16);
    this.parentSpanId = init.parent?.spanId ?? init.parentSpanId;
    this.sampled = init.sampled;
    this.sampleRate = init.sampleRate;
    this.root = init.parent?.root ?? this;
    this.startTime = init.startTime ?? timestampInSeconds();
    this.scopes = init.scopes;
    this.dsc = init.dsc;
    this.name = init.name;
    this.op = init.op;
    this.origin = init.origin ?? "manual";
    this.attributes = { ...init.attributes };
    this.owner = init.owner;
    this.eventId = uuid4();
    if (this.isRoot() && this.sampled && init.sampleRate !== undefined) this.attributes[SAMPLE_RATE_ATTR] = init.sampleRate;
    this.owner?.onSpanStart(this);
  }

  isRoot(): boolean {
    return this.root === this;
  }
  isRecording(): boolean {
    return this.sampled && this.endTime === undefined;
  }
  setAttribute(key: string, value: SpanAttributeValue): this {
    if (value === undefined) delete this.attributes[key];
    else this.attributes[key] = value;
    return this;
  }
  setAttributes(attrs: SpanAttributes): this {
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    return this;
  }
  setStatus(status: SpanStatus): this {
    this.status = status;
    return this;
  }
  setHttpStatus(code: number): this {
    this.setAttribute("http.response.status_code", code);
    if (!this.status || this.status === "ok") this.status = statusFromHttp(code);
    return this;
  }
  updateName(name: string): this {
    this.name = name;
    return this;
  }
  setMeasurement(name: string, value: number, unit?: string): this {
    this.root.measurements[name] = { value, unit };
    return this;
  }
  /** Ends the span once; later calls do nothing. */
  end(endTime?: number): void {
    if (this.endTime !== undefined) return;
    this.endTime = endTime ?? timestampInSeconds();
    if (this.sampled && !this.isRoot() && this.root.finished.length < MAX_SPANS) this.root.finished.push(this);
    this.owner?.onSpanEnd(this);
  }

  toJSON(): SpanJSON {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.attributes)) if (v !== undefined) data[k] = v;
    const out: SpanJSON = {
      span_id: this.spanId,
      trace_id: this.traceId,
      description: this.name,
      start_timestamp: this.startTime,
      timestamp: this.endTime ?? timestampInSeconds(),
      origin: this.origin,
    };
    if (this.parentSpanId) out.parent_span_id = this.parentSpanId;
    if (this.op) out.op = this.op;
    if (this.status) out.status = this.status;
    if (Object.keys(data).length) out.data = data;
    return out;
  }
}
