// Rate limits the ingest asks for (PROTOCOL.md §10): X-Loglize-Rate-Limits, else Retry-After on a 429.

import type { DataCategory } from "./types.js";

/** Category -> time (ms since epoch) until which it is not sent. "all" covers every category. */
export type RateLimits = Partial<Record<DataCategory | "all", number>>;

export const DEFAULT_RETRY_AFTER_MS = 60_000;

export function parseRetryAfter(value: string | null | undefined, now: number): number {
  if (!value) return DEFAULT_RETRY_AFTER_MS;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : DEFAULT_RETRY_AFTER_MS;
}

/** The limits after a response. */
export function updateRateLimits(
  limits: RateLimits,
  res: { statusCode?: number; headers?: Record<string, string | null | undefined> },
  now = Date.now(),
): RateLimits {
  const out: RateLimits = { ...limits };
  const header = res.headers?.["x-loglize-rate-limits"] ?? res.headers?.["x-sentry-rate-limits"];
  const retryAfter = res.headers?.["retry-after"];
  if (header) {
    // "<seconds>:<cat;cat>:<scope>[:<reason>], ..."
    for (const limit of header.trim().split(",")) {
      const [secs, cats] = limit.trim().split(":", 2);
      const until = now + (Number.isFinite(Number(secs)) ? Number(secs) : 60) * 1000;
      if (!cats) {
        out.all = until;
      } else {
        for (const c of cats.split(";")) if (c) out[c as DataCategory] = until;
      }
    }
  } else if (res.statusCode === 429 || res.statusCode === 503) {
    out.all = now + parseRetryAfter(retryAfter, now);
  }
  return out;
}

export function isRateLimited(limits: RateLimits, category: DataCategory, now = Date.now()): boolean {
  return (limits[category] ?? 0) > now || (limits.all ?? 0) > now;
}
