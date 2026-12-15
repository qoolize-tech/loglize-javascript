// One wrapper per global (fetch, XMLHttpRequest, console, history) that integrations subscribe to, so several
// integrations (breadcrumbs, tracing) never wrap the same function twice.

import { getCarrier, safe } from "@loglize/core";

export interface FetchData {
  method: string;
  url: string;
  args: [RequestInfo | URL, RequestInit | undefined];
  start: number;
  end?: number;
  status?: number;
  error?: unknown;
  /** Set by a handler on the start call, read by the same handler at the end. */
  state: Record<string, unknown>;
}

export interface XhrData {
  method: string;
  url: string;
  xhr: XMLHttpRequest;
  start: number;
  end?: number;
  status?: number;
  state: Record<string, unknown>;
}

type Handlers = {
  fetchStart: ((d: FetchData) => void)[];
  fetchEnd: ((d: FetchData) => void)[];
  xhrStart: ((d: XhrData) => void)[];
  xhrEnd: ((d: XhrData) => void)[];
  console: ((level: string, args: unknown[]) => void)[];
  history: ((from: string, to: string) => void)[];
};

function handlers(): Handlers {
  const stash = getCarrier().stash;
  return (stash.browserHandlers ??= { fetchStart: [], fetchEnd: [], xhrStart: [], xhrEnd: [], console: [], history: [] }) as Handlers;
}

export function on<K extends keyof Handlers>(k: K, fn: Handlers[K][number]): void {
  (handlers()[k] as unknown[]).push(fn);
  install(k);
}

function emit<K extends keyof Handlers>(k: K, ...args: Parameters<Handlers[K][number]>): void {
  for (const fn of handlers()[k] as ((...a: unknown[]) => void)[]) safe(() => fn(...args));
}

function install(k: keyof Handlers): void {
  const stash = getCarrier().stash;
  const key = `installed:${k.replace(/Start|End$/, "")}`;
  if (stash[key]) return;
  stash[key] = true;
  const w = globalThis as unknown as Window & typeof globalThis;
  if (k === "fetchStart" || k === "fetchEnd") {
    if (typeof w.fetch !== "function") return;
    const orig = w.fetch;
    stash.originalFetch = orig;
    w.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : undefined;
      const d: FetchData = {
        method: (init?.method ?? req?.method ?? "GET").toUpperCase(),
        url: typeof input === "string" ? input : input instanceof URL ? input.href : (req?.url ?? String(input)),
        args: [input, init],
        start: Date.now(),
        state: {},
      };
      emit("fetchStart", d);
      return orig.apply(this, d.args).then(
        (res) => {
          d.end = Date.now();
          d.status = res.status;
          emit("fetchEnd", d);
          return res;
        },
        (err: unknown) => {
          d.end = Date.now();
          d.error = err;
          emit("fetchEnd", d);
          throw err;
        },
      );
    };
  } else if (k === "xhrStart" || k === "xhrEnd") {
    if (typeof w.XMLHttpRequest !== "function") return;
    const proto = w.XMLHttpRequest.prototype;
    const open = proto.open;
    const send = proto.send;
    const data = new WeakMap<XMLHttpRequest, XhrData>();
    proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      data.set(this, { method: String(method).toUpperCase(), url: String(url), xhr: this, start: 0, state: {} });
      return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
    } as typeof proto.open;
    proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const d = data.get(this);
      if (d) {
        d.start = Date.now();
        emit("xhrStart", d);
        this.addEventListener("loadend", () => {
          d.end = Date.now();
          d.status = this.status;
          emit("xhrEnd", d);
        });
      }
      return send.call(this, body);
    };
  } else if (k === "console") {
    for (const level of ["debug", "info", "log", "warn", "error", "assert"]) {
      const c = w.console as unknown as Record<string, (...a: unknown[]) => void>;
      const orig = c?.[level];
      if (typeof orig !== "function") continue;
      c[level] = function (...args: unknown[]) {
        emit("console", level, args);
        return orig.apply(this, args);
      };
    }
  } else if (k === "history") {
    if (!w.history || !w.addEventListener) return;
    let last = w.location.href;
    const changed = () => {
      const to = w.location.href;
      if (to === last) return;
      const from = last;
      last = to;
      emit("history", from, to);
    };
    for (const m of ["pushState", "replaceState"] as const) {
      const orig = w.history[m];
      w.history[m] = function (this: History, ...args: Parameters<History["pushState"]>) {
        const r = orig.apply(this, args);
        changed();
        return r;
      };
    }
    w.addEventListener("popstate", changed);
  }
}
