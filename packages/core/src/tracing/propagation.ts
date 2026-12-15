// W3C traceparent and baggage with the loglize- keys (PROTOCOL.md §9).

import type { DynamicSamplingContext } from "../types.js";

export interface TraceparentData {
  traceId: string;
  parentSpanId: string;
  sampled?: boolean;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function parseTraceparent(header: string | null | undefined): TraceparentData | undefined {
  const m = header ? TRACEPARENT.exec(header.trim().toLowerCase()) : null;
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return undefined;
  return { traceId: m[1], parentSpanId: m[2], sampled: (parseInt(m[3], 16) & 1) === 1 };
}

export function makeTraceparent(traceId: string, spanId: string, sampled: boolean | undefined): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

export const BAGGAGE_PREFIX = "loglize-";
const MAX_BAGGAGE = 8192;

/** All baggage entries (decoded). */
export function parseBaggage(header: string | string[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const [kv] = part.split(";");
    const i = kv.indexOf("=");
    if (i <= 0) continue;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** The loglize- entries of baggage as a sampling context. */
export function dscFromBaggage(entries: Record<string, string>): Partial<DynamicSamplingContext> | undefined {
  const dsc: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) if (k.startsWith(BAGGAGE_PREFIX)) dsc[k.slice(BAGGAGE_PREFIX.length)] = v;
  return Object.keys(dsc).length ? (dsc as Partial<DynamicSamplingContext>) : undefined;
}

/** A baggage header: the sampling context as loglize- entries, after other vendors' entries from `existing`. */
export function makeBaggage(dsc: Partial<DynamicSamplingContext>, existing?: string | null): string {
  const keep: string[] = [];
  if (existing) {
    for (const part of existing.split(",")) {
      const k = part.split("=")[0]?.trim();
      if (k && !k.startsWith(BAGGAGE_PREFIX)) keep.push(part.trim());
    }
  }
  for (const [k, v] of Object.entries(dsc)) {
    if (v === undefined || v === "") continue;
    keep.push(`${BAGGAGE_PREFIX}${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  let out = "";
  for (const p of keep) {
    const next = out ? `${out},${p}` : p;
    if (next.length > MAX_BAGGAGE) break;
    out = next;
  }
  return out;
}
