export { SDK_VERSION } from "./version.js";
export type * from "./types.js";
export { Client, SEVERITY, debugIdsByFile, type ClientOptions, type Integration, type SamplingContext, type TransportFactoryOptions } from "./client.js";
export { Scope, mergeScopes, newPropagationContext, type EventProcessor, type PropagationContext } from "./scope.js";
export { getCarrier, setAsyncContextStrategy, stackStrategy, type AsyncContextStrategy } from "./carrier.js";
export { parseDsn, dsnToString, envelopeEndpoint, envelopeEndpointWithAuth, authHeader, ingestBase, type Dsn } from "./dsn.js";
export { createEnvelope, serializeEnvelope, itemCategory } from "./envelope.js";
export { createTransport, type Transport, type TransportRequest, type TransportResponse, type MakeRequest, type DiscardReason } from "./transport.js";
export { updateRateLimits, isRateLimited, type RateLimits } from "./ratelimit.js";
export { parseStack, isInApp } from "./stacktrace.js";
export { eventFromException, eventFromMessage, exceptionsFromError } from "./eventbuilder.js";
export { Span, statusFromHttp, SAMPLE_RATE_ATTR, type SpanStatus, type SpanAttributes, type SpanAttributeValue } from "./tracing/span.js";
export {
  startSpan,
  startSpanManual,
  startInactiveSpan,
  getActiveSpan,
  getRootSpan,
  withActiveSpan,
  continueTrace,
  getTraceData,
  shouldPropagateTo,
  type StartSpanOptions,
} from "./tracing/trace.js";
export { parseTraceparent, makeTraceparent, parseBaggage, makeBaggage, dscFromBaggage } from "./tracing/propagation.js";
export {
  getClient,
  initAndBind,
  captureException,
  captureMessage,
  captureEvent,
  captureFeedback,
  captureCheckIn,
  withMonitor,
  addBreadcrumb,
  setUser,
  setTag,
  setTags,
  setExtra,
  setExtras,
  setContext,
  withScope,
  withIsolationScope,
  getCurrentScope,
  getGlobalScope,
  getIsolationScope,
  lastEventId,
  flush,
  close,
  isEnabled,
  logger,
  metrics,
  fmt,
} from "./sdk.js";
export { uuid4, randomHex, timestampInSeconds, normalize, safeJSON, isError, truncate, matchesAny, safe, GLOBAL } from "./utils.js";
export { wrapMcpServer, instrumentAiCall, type AiCallInfo } from "./ai.js";
