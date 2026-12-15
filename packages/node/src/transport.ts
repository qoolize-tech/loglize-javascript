// Sends envelopes with node:http(s), gzip for bodies over 1 KB, a keep-alive agent, a 30 s timeout.

import { createTransport, type Transport, type TransportFactoryOptions } from "@loglize/core";
import * as http from "node:http";
import * as https from "node:https";
import { gzipSync } from "node:zlib";

const GZIP_OVER = 1024;
const TIMEOUT_MS = 30_000;

export interface NodeTransportOptions {
  /** An HTTP(S) proxy URL; defaults to none (the ingest is reached directly). */
  agent?: http.Agent;
  headers?: Record<string, string>;
  bufferSize?: number;
}

export function makeNodeTransport(extra: NodeTransportOptions = {}) {
  return (o: TransportFactoryOptions): Transport => {
    const url = new URL(o.url);
    const mod = url.protocol === "http:" ? http : https;
    const agent = extra.agent ?? new mod.Agent({ keepAlive: true, maxSockets: 30, timeout: 2000 });
    return createTransport({ bufferSize: extra.bufferSize, recordDropped: o.recordDropped, debugLog: o.debugLog }, (req) =>
      new Promise((resolve, reject) => {
        let body: Buffer = typeof req.body === "string" ? Buffer.from(req.body, "utf8") : Buffer.from(req.body);
        const headers: Record<string, string | number> = { ...o.headers, ...extra.headers };
        if (body.length > GZIP_OVER) {
          body = gzipSync(body);
          headers["Content-Encoding"] = "gzip";
        }
        headers["Content-Length"] = body.length;
        const r = mod.request(
          { method: "POST", hostname: url.hostname, port: url.port || undefined, path: url.pathname + url.search, headers, agent, timeout: TIMEOUT_MS },
          (res) => {
            res.on("data", () => undefined);
            res.on("end", () => undefined);
            res.resume();
            const h = res.headers;
            const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(",") : v);
            resolve({
              statusCode: res.statusCode,
              headers: {
                "x-loglize-rate-limits": one(h["x-loglize-rate-limits"]),
                "x-sentry-rate-limits": one(h["x-sentry-rate-limits"]),
                "retry-after": one(h["retry-after"]),
              },
            });
          },
        );
        r.on("timeout", () => r.destroy(new Error("timeout")));
        r.on("error", reject);
        // Mark the request so the SDK's own HTTP instrumentation leaves it alone.
        (r as unknown as Record<string, boolean>).__loglize__ = true;
        r.end(body);
      }),
    );
  };
}
