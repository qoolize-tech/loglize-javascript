// fetch with keepalive (sends survive page unloads). The key goes in the query string and the body is text/plain,
// so the request needs no CORS preflight.

import { createTransport, envelopeEndpointWithAuth, type Transport, type TransportFactoryOptions } from "@loglize/core";

const KEEPALIVE_LIMIT = 60_000; // browsers cap keepalive bodies at 64 KiB in total

export function makeFetchTransport() {
  return (o: TransportFactoryOptions): Transport => {
    const client = /client=([^,]+)/.exec(o.headers["X-Loglize-Auth"] ?? "")?.[1] ?? "loglize.javascript.browser";
    const url = o.tunnel ?? envelopeEndpointWithAuth(o.dsn, client);
    let pendingKeepalive = 0;
    return createTransport({ recordDropped: o.recordDropped, debugLog: o.debugLog, bufferSize: 30 }, (req) => {
      const size = typeof req.body === "string" ? req.body.length : req.body.byteLength;
      const keepalive = pendingKeepalive + size <= KEEPALIVE_LIMIT;
      if (keepalive) pendingKeepalive += size;
      const fetchImpl = nativeFetch();
      return fetchImpl(url, {
        method: "POST",
        body: req.body as BodyInit,
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        keepalive,
        referrerPolicy: "strict-origin",
        credentials: "omit",
      }).then(
        (res) => {
          if (keepalive) pendingKeepalive -= size;
          return {
            statusCode: res.status,
            headers: {
              "x-loglize-rate-limits": res.headers.get("X-Loglize-Rate-Limits"),
              "retry-after": res.headers.get("Retry-After"),
            },
          };
        },
        (err) => {
          if (keepalive) pendingKeepalive -= size;
          throw err;
        },
      );
    });
  };
}

/** The browser's own fetch, not a wrapped one (the SDK's breadcrumbs/tracing wrap window.fetch). */
export function nativeFetch(): typeof fetch {
  const stash = (globalThis as unknown as { __LOGLIZE__?: { stash: Record<string, unknown> } }).__LOGLIZE__?.stash;
  return ((stash?.originalFetch as typeof fetch | undefined) ?? fetch).bind(globalThis);
}
