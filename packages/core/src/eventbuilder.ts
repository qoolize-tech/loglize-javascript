// Turns thrown values and messages into events.

import { parseStack } from "./stacktrace.js";
import type { Event, EventHint, Exception, Mechanism, SeverityLevel } from "./types.js";
import { describeNonError, isError, isPlainObject, normalize, truncate } from "./utils.js";

/** How many errors of a cause chain (or an AggregateError) are kept. */
export const MAX_LINKED_ERRORS = 5;
const MAX_VALUE = 8192;

function exceptionFrom(err: Error): Exception {
  const ex: Exception = {
    type: err.name || (err.constructor as { name?: string })?.name || "Error",
    value: truncate(String(err.message ?? ""), MAX_VALUE),
  };
  const frames = parseStack(err.stack);
  if (frames.length) ex.stacktrace = { frames };
  return ex;
}

/**
 * The exception list of an event, innermost cause last (PROTOCOL.md §5), with the cause chain and
 * AggregateError members linked by exception ids.
 */
export function exceptionsFromError(err: Error, mechanism: Mechanism): Exception[] {
  const out: Exception[] = [];
  const seen = new Set<unknown>();
  const visit = (e: Error, parentId: number | undefined, source: string | undefined) => {
    if (out.length >= MAX_LINKED_ERRORS || seen.has(e)) return;
    seen.add(e);
    const ex = exceptionFrom(e);
    const id = out.length;
    ex.mechanism = { ...(id === 0 ? mechanism : { type: "chained", handled: mechanism.handled }), exception_id: id };
    if (parentId !== undefined) {
      ex.mechanism.parent_id = parentId;
      if (source) ex.mechanism.source = source;
    }
    const errors = (e as { errors?: unknown }).errors;
    if (Array.isArray(errors)) ex.mechanism.is_exception_group = true;
    out.push(ex);
    const cause = (e as { cause?: unknown }).cause;
    if (isError(cause)) visit(cause, id, "cause");
    if (Array.isArray(errors)) errors.forEach((x, i) => isError(x) && visit(x, id, `errors[${i}]`));
  };
  visit(err, undefined, undefined);
  // The wire order is oldest cause first, the top-level error last.
  return out.reverse();
}

/** An event for a captured exception: errors as they are, other values described. */
export function eventFromException(exception: unknown, hint: EventHint): Event {
  const mechanism: Mechanism = { type: "generic", handled: true, ...hint.mechanism };
  let err: Error;
  const extra: Record<string, unknown> = {};
  if (isError(exception)) {
    err = exception;
    const own = Object.keys(err).filter((k) => !["stack", "message", "name", "cause", "errors"].includes(k));
    if (own.length) {
      const data: Record<string, unknown> = {};
      for (const k of own) data[k] = (err as unknown as Record<string, unknown>)[k];
      extra[err.name || "Error"] = normalize(data, 3);
    }
  } else if (isPlainObject(exception) && typeof exception.message === "string" && typeof exception.name === "string") {
    // An error-like plain object (e.g. a rejected fetch response body).
    err = Object.assign(new Error(exception.message), { name: exception.name });
    err.stack = typeof exception.stack === "string" ? exception.stack : hint.syntheticException?.stack;
    mechanism.synthetic = !exception.stack;
  } else {
    err = new Error(describeNonError(exception));
    err.name = isPlainObject(exception) ? "Error" : "Error";
    err.stack = hint.syntheticException?.stack;
    mechanism.synthetic = true;
    if (isPlainObject(exception)) extra.__serialized__ = normalize(exception, 3);
  }
  const values = exceptionsFromError(err, mechanism);
  if (mechanism.synthetic && values.length) {
    // The synthetic stack was taken in the SDK's capture call: drop the SDK's frames on top.
    const top = values[values.length - 1];
    if (top.stacktrace) top.stacktrace.frames = top.stacktrace.frames.slice(0, Math.max(1, top.stacktrace.frames.length - 1));
  }
  const ev: Event = { exception: { values }, level: "error" };
  if (Object.keys(extra).length) ev.extra = extra;
  return ev;
}

/** An event for a message, with the stack of the call site when attachStacktrace is on. */
export function eventFromMessage(message: string, level: SeverityLevel, hint: EventHint, attachStacktrace: boolean): Event {
  const ev: Event = { level, message: { formatted: truncate(message, MAX_VALUE) } };
  if (attachStacktrace && hint.syntheticException) {
    const frames = parseStack(hint.syntheticException.stack, 1);
    if (frames.length) {
      ev.exception = { values: [{ value: message, stacktrace: { frames }, mechanism: { type: "generic", synthetic: true, handled: true } }] };
    }
  }
  return ev;
}
