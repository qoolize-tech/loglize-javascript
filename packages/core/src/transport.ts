// Sending envelopes: a bounded queue of requests, rate limits and drop counting. The request itself (fetch, node
// https) comes from the platform package.

import { itemCategory, itemQuantity, serializeEnvelope } from "./envelope.js";
import { isRateLimited, updateRateLimits, type RateLimits } from "./ratelimit.js";
import type { DataCategory, Envelope } from "./types.js";

export interface TransportRequest {
  body: string | Uint8Array;
}

export interface TransportResponse {
  statusCode?: number;
  headers?: Record<string, string | null | undefined>;
}

export type MakeRequest = (req: TransportRequest) => PromiseLike<TransportResponse>;

export type DiscardReason =
  | "before_send"
  | "event_processor"
  | "sample_rate"
  | "ratelimit_backoff"
  | "queue_overflow"
  | "network_error"
  | "send_error"
  | "buffer_overflow";

export interface Transport {
  send(envelope: Envelope): PromiseLike<TransportResponse | void>;
  flush(timeoutMs?: number): PromiseLike<boolean>;
}

export interface TransportOptions {
  /** Requests in flight at most; more are dropped (queue_overflow). */
  bufferSize?: number;
  recordDropped?: (reason: DiscardReason, category: DataCategory, quantity: number) => void;
  debugLog?: (msg: string) => void;
}

export const DEFAULT_BUFFER_SIZE = 64;

export function createTransport(options: TransportOptions, makeRequest: MakeRequest): Transport {
  const bufferSize = options.bufferSize ?? DEFAULT_BUFFER_SIZE;
  const inFlight = new Set<PromiseLike<unknown>>();
  let limits: RateLimits = {};
  let warnedAuth = false;
  const drop = (env: Envelope, reason: DiscardReason) => {
    for (const item of env[1]) options.recordDropped?.(reason, itemCategory(item[0].type), itemQuantity(item));
  };

  return {
    send(envelope) {
      const now = Date.now();
      const kept = envelope[1].filter((item) => {
        const cat = itemCategory(item[0].type);
        if (isRateLimited(limits, cat, now)) {
          options.recordDropped?.("ratelimit_backoff", cat, itemQuantity(item));
          return false;
        }
        return true;
      });
      if (!kept.length) return Promise.resolve();
      const env: Envelope = [envelope[0], kept];
      if (inFlight.size >= bufferSize) {
        drop(env, "queue_overflow");
        return Promise.resolve();
      }
      // Serialized now: payloads are snapshots of the moment they were sent, whatever changes later.
      let body: string | Uint8Array;
      try {
        body = serializeEnvelope(env);
      } catch {
        drop(env, "send_error");
        return Promise.resolve();
      }
      const p = Promise.resolve()
        .then(() => makeRequest({ body }))
        .then(
          (res) => {
            limits = updateRateLimits(limits, res);
            const code = res.statusCode ?? 200;
            if ((code === 401 || code === 403) && !warnedAuth) {
              warnedAuth = true;
              options.debugLog?.(`Loglize rejected the project key (HTTP ${code}): check the DSN.`);
            } else if (code === 413) {
              options.debugLog?.("Loglize: envelope too large, dropped.");
            }
            if (code >= 400 && code !== 429) drop(env, "send_error");
            return res;
          },
          (err: unknown) => {
            drop(env, "network_error");
            options.debugLog?.(`Loglize: could not send (${String(err)}).`);
          },
        );
      inFlight.add(p);
      const done = () => inFlight.delete(p);
      p.then(done, done);
      return p;
    },
    flush(timeoutMs) {
      if (!inFlight.size) return Promise.resolve(true);
      const all = Promise.all([...inFlight]).then(() => true);
      if (!timeoutMs) return all;
      return Promise.race([
        all,
        new Promise<boolean>((r) => {
          const t = setTimeout(() => r(false), timeoutMs);
          (t as { unref?: () => void }).unref?.();
        }),
      ]);
    },
  };
}
