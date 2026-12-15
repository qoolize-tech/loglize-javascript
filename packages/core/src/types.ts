// Wire types of the Loglize protocol v1 (loglize-platform docs/PROTOCOL.md) and the SDK's public option types.

export type SeverityLevel = "fatal" | "error" | "warning" | "info" | "debug";

export interface User {
  id?: string | number;
  email?: string;
  username?: string;
  ip_address?: string;
  [key: string]: unknown;
}

export interface StackFrame {
  filename?: string;
  abs_path?: string;
  function?: string;
  module?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  pre_context?: string[];
  context_line?: string;
  post_context?: string[];
  /** Kept for the SDK, removed before sending. */
  debug_id?: string;
}

export interface Mechanism {
  type: string;
  handled?: boolean;
  synthetic?: boolean;
  data?: Record<string, unknown>;
  /** Linked errors (cause chain): which exception this one came from. */
  exception_id?: number;
  parent_id?: number;
  source?: string;
  is_exception_group?: boolean;
}

export interface Exception {
  type?: string;
  value?: string;
  module?: string;
  mechanism?: Mechanism;
  stacktrace?: { frames: StackFrame[] };
}

export interface Breadcrumb {
  timestamp?: number;
  type?: string;
  category?: string;
  level?: SeverityLevel;
  message?: string;
  data?: Record<string, unknown>;
}

export interface RequestData {
  method?: string;
  url?: string;
  query_string?: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  data?: unknown;
  env?: Record<string, string>;
}

export interface SdkInfo {
  name: string;
  version: string;
  integrations?: string[];
  packages?: { name: string; version: string }[];
}

export interface TraceContext {
  [key: string]: unknown;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  op?: string;
  status?: string;
  origin?: string;
  data?: Record<string, unknown>;
}

export interface Contexts {
  trace?: TraceContext;
  [key: string]: Record<string, unknown> | undefined;
}

export interface SpanJSON {
  span_id: string;
  parent_span_id?: string;
  trace_id: string;
  op?: string;
  description?: string;
  start_timestamp: number;
  timestamp: number;
  status?: string;
  origin?: string;
  data?: Record<string, unknown>;
}

export interface Measurement {
  value: number;
  unit?: string;
}

export interface DebugImage {
  type: "sourcemap";
  code_file: string;
  debug_id: string;
}

export interface Event {
  event_id?: string;
  type?: "transaction" | "feedback";
  timestamp?: number;
  start_timestamp?: number;
  platform?: string;
  level?: SeverityLevel;
  logger?: string;
  release?: string;
  dist?: string;
  environment?: string;
  server_name?: string;
  transaction?: string;
  message?: { formatted: string; message?: string; params?: unknown[] };
  exception?: { values: Exception[] };
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  user?: User;
  request?: RequestData;
  contexts?: Contexts;
  breadcrumbs?: { values: Breadcrumb[] };
  fingerprint?: string[];
  debug_meta?: { images: DebugImage[] };
  sdk?: SdkInfo;
  spans?: SpanJSON[];
  measurements?: Record<string, Measurement>;
  modules?: Record<string, string>;
}

export interface EventHint {
  originalException?: unknown;
  syntheticException?: Error;
  mechanism?: Partial<Mechanism>;
  attachments?: Attachment[];
  /** Data integrations pass between themselves. */
  data?: Record<string, unknown>;
}

export interface Attachment {
  filename: string;
  data: string | Uint8Array;
  contentType?: string;
}

/** Envelope item types (PROTOCOL.md §4). */
export type ItemType =
  | "event"
  | "transaction"
  | "span"
  | "log"
  | "trace_metric"
  | "check_in"
  | "session"
  | "sessions"
  | "feedback"
  | "attachment"
  | "replay_event"
  | "replay_recording"
  | "profile"
  | "client_report";

/** Rate-limit categories (PROTOCOL.md §10). */
export type DataCategory =
  | "error"
  | "transaction"
  | "span"
  | "log_item"
  | "attachment"
  | "session"
  | "replay"
  | "profile"
  | "monitor"
  | "feedback"
  | "metric"
  | "internal";

export interface EnvelopeHeader {
  event_id?: string;
  sent_at?: string;
  sdk?: { name: string; version: string };
  dsn?: string;
  trace?: DynamicSamplingContext;
}

export interface EnvelopeItemHeader {
  type: ItemType;
  length?: number;
  filename?: string;
  content_type?: string;
  item_count?: number;
  attachment_type?: string;
}

export type EnvelopeItem = [EnvelopeItemHeader, unknown];
export type Envelope = [EnvelopeHeader, EnvelopeItem[]];

/** What travels with a trace across services and to the ingest (PROTOCOL.md §9). */
export interface DynamicSamplingContext {
  trace_id: string;
  public_key: string;
  release?: string;
  environment?: string;
  sample_rate?: string;
  sampled?: string;
  transaction?: string;
}

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export type AttributeValue = string | number | boolean;
export interface TypedAttribute {
  value: AttributeValue;
  type: "string" | "integer" | "double" | "boolean";
}

export interface LogItem {
  timestamp: number;
  trace_id?: string;
  span_id?: string;
  level: LogLevel;
  body: string;
  severity_number?: number;
  attributes?: Record<string, TypedAttribute>;
}

export interface MetricItem {
  timestamp: number;
  name: string;
  type: "counter" | "gauge" | "distribution";
  value: number;
  unit?: string;
  trace_id?: string;
  span_id?: string;
  attributes?: Record<string, TypedAttribute>;
}

export type CheckInStatus = "in_progress" | "ok" | "error";

export interface MonitorConfig {
  schedule: { type: "crontab"; value: string } | { type: "interval"; value: number; unit: "minute" | "hour" | "day" | "week" | "month" | "year" };
  checkinMargin?: number;
  maxRuntime?: number;
  timezone?: string;
  failureIssueThreshold?: number;
  recoveryThreshold?: number;
}

export interface CheckIn {
  monitorSlug: string;
  status: CheckInStatus;
  checkInId?: string;
  duration?: number;
}

export interface FeedbackInput {
  message: string;
  name?: string;
  email?: string;
  url?: string;
  associatedEventId?: string;
  source?: string;
  tags?: Record<string, string>;
}

export type SessionStatus = "ok" | "exited" | "crashed" | "abnormal";

export interface SessionJSON {
  sid: string;
  did?: string;
  init: boolean;
  started: string;
  timestamp: string;
  status: SessionStatus;
  errors: number;
  duration?: number;
  attrs: { release?: string; environment?: string; user_agent?: string; ip_address?: string };
}
