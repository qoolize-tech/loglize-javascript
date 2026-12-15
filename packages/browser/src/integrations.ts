// Browser integrations: uncaught errors, breadcrumbs, request context, release-health sessions.

import {
  addBreadcrumb,
  captureEvent,
  captureException,
  getClient,
  getIsolationScope,
  isError,
  normalize,
  safe,
  uuid4,
  type Event,
  type Integration,
  type SessionJSON,
  type SeverityLevel,
} from "@loglize/core";
import { on } from "./instrument.js";

const w = (typeof window !== "undefined" ? window : undefined) as (Window & typeof globalThis) | undefined;

// ─── Uncaught errors ────────────────────────────────────────────────────────

/** Errors that reach window.onerror and promise rejections nobody handled. */
export function globalHandlersIntegration(options: { onerror?: boolean; onunhandledrejection?: boolean } = {}): Integration {
  return {
    name: "GlobalHandlers",
    setupOnce() {
      if (!w) return;
      if (options.onerror !== false) {
        w.addEventListener("error", (e: ErrorEvent) => {
          if (!getClient()) return;
          markSessionCrashed();
          if (isError(e.error)) {
            captureException(e.error, { mechanism: { type: "onerror", handled: false } });
            return;
          }
          // Cross-origin scripts without CORS give "Script error." and no error object.
          const ev: Event = {
            level: "error",
            exception: {
              values: [{
                type: "Error",
                value: e.message || "Unknown error",
                mechanism: { type: "onerror", handled: false, synthetic: true },
                stacktrace: e.filename ? { frames: [{ filename: e.filename, abs_path: e.filename, lineno: e.lineno, colno: e.colno, function: "?", in_app: true }] } : undefined,
              }],
            },
          };
          captureEvent(ev, { originalException: e });
        });
      }
      if (options.onunhandledrejection !== false) {
        w.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
          if (!getClient()) return;
          let reason: unknown = e.reason;
          // Some libraries wrap the reason: { detail: { reason } }.
          const detail = (e as unknown as { detail?: { reason?: unknown } }).detail;
          if (reason === undefined && detail?.reason !== undefined) reason = detail.reason;
          if (isError(reason)) {
            captureException(reason, { mechanism: { type: "onunhandledrejection", handled: false } });
          } else {
            captureEvent(
              {
                level: "error",
                exception: { values: [{ type: "UnhandledRejection", value: `Non-Error promise rejection captured with value: ${String(safe(() => JSON.stringify(normalize(reason, 2))) ?? reason).slice(0, 500)}`, mechanism: { type: "onunhandledrejection", handled: false, synthetic: true } }] },
              },
              { originalException: reason },
            );
          }
        });
      }
    },
  };
}

// ─── Breadcrumbs ────────────────────────────────────────────────────────────

export interface BreadcrumbsOptions {
  console?: boolean;
  dom?: boolean;
  fetch?: boolean;
  xhr?: boolean;
  history?: boolean;
}

const CONSOLE_LEVEL: Record<string, SeverityLevel> = { debug: "debug", info: "info", log: "info", warn: "warning", error: "error", assert: "error" };

/** A short CSS-like path of a clicked element: "form#checkout > button.primary[name=pay]". */
export function elementPath(el: Element | null, maxDepth = 5): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && parts.length < maxDepth && cur.nodeType === 1 && cur.tagName !== "HTML" && cur.tagName !== "BODY") {
    let p = cur.tagName.toLowerCase();
    if (cur.id) p += `#${cur.id}`;
    const cls = typeof cur.className === "string" ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) p += `.${cls.join(".")}`;
    for (const attr of ["name", "type", "aria-label", "data-testid"]) {
      const v = cur.getAttribute(attr);
      if (v && (attr !== "type" || cur.tagName === "INPUT" || cur.tagName === "BUTTON")) {
        p += `[${attr}="${v.slice(0, 30)}"]`;
        break;
      }
    }
    parts.unshift(p);
    if (cur.id) break;
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

export function breadcrumbsIntegration(options: BreadcrumbsOptions = {}): Integration {
  return {
    name: "Breadcrumbs",
    setupOnce() {
      if (options.console !== false) {
        on("console", (level, args) =>
          addBreadcrumb({
            category: "console",
            level: CONSOLE_LEVEL[level] ?? "info",
            message: args.map((a) => (typeof a === "string" ? a : safe(() => JSON.stringify(normalize(a, 2))) ?? String(a))).join(" ").slice(0, 1000),
            data: { logger: "console" },
          }),
        );
      }
      if (options.dom !== false && w) {
        let last: { target: EventTarget | null; type: string; at: number } | undefined;
        const handler = (type: string) => (e: Event & globalThis.Event) => {
          const target = (e as unknown as { target: EventTarget | null }).target;
          // One crumb per element for a burst of keypresses or duplicate click listeners.
          const now = Date.now();
          if (last && last.target === target && last.type === type && now - last.at < 1000) return;
          last = { target, type, at: now };
          const path = safe(() => elementPath(target as Element));
          if (path) addBreadcrumb({ category: `ui.${type}`, message: path });
        };
        w.document.addEventListener("click", handler("click") as unknown as EventListener, { capture: true, passive: true });
        w.document.addEventListener("keypress", handler("input") as unknown as EventListener, { capture: true, passive: true });
      }
      const http = (method: string, url: string, status: number | undefined, error: unknown, start: number, end: number | undefined) => {
        const client = getClient();
        if (client?.dsn && url.includes(client.dsn.host) && url.includes("/envelope/")) return;
        addBreadcrumb({
          category: "http",
          type: "http",
          level: error || (status ?? 0) >= 500 ? "error" : (status ?? 0) >= 400 ? "warning" : "info",
          data: { method, url: url.split("?")[0], ...(status ? { status_code: status } : {}), ...(error ? { error: String(error) } : {}), ...(end ? { duration_ms: end - start } : {}) },
        });
      };
      if (options.fetch !== false) on("fetchEnd", (d) => http(d.method, d.url, d.status, d.error, d.start, d.end));
      if (options.xhr !== false) on("xhrEnd", (d) => http(d.method, d.url, d.status, undefined, d.start, d.end));
      if (options.history !== false) {
        on("history", (from, to) => {
          const strip = (u: string) => safe(() => new URL(u).pathname + new URL(u).search) ?? u;
          addBreadcrumb({ category: "navigation", data: { from: strip(from), to: strip(to) } });
        });
      }
    },
  };
}

// ─── Request context ────────────────────────────────────────────────────────

/** The page URL, user agent and referrer on every event. */
export function httpContextIntegration(): Integration {
  return {
    name: "HttpContext",
    processEvent(event) {
      if (!w) return event;
      const headers: Record<string, string> = { ...event.request?.headers };
      if (w.navigator?.userAgent) headers["User-Agent"] = w.navigator.userAgent;
      if (w.document?.referrer) headers.Referer = w.document.referrer;
      event.request = { ...event.request, url: event.request?.url ?? w.location.href, headers };
      const nav = w.navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } };
      event.contexts = {
        browser: { name: browserName(nav.userAgent), user_agent: nav.userAgent },
        os: nav.userAgentData?.platform ? { name: nav.userAgentData.platform } : {},
        device: { screen_resolution: `${w.screen?.width}x${w.screen?.height}`, ...(nav.userAgentData ? { mobile: nav.userAgentData.mobile } : {}) },
        culture: { locale: nav.language, timezone: safe(() => Intl.DateTimeFormat().resolvedOptions().timeZone) },
        ...event.contexts,
      };
      return event;
    },
  };
}

function browserName(ua: string): string {
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "Unknown";
}

// ─── Sessions ───────────────────────────────────────────────────────────────

interface BrowserSession extends SessionJSON {
  crashed?: boolean;
}

function currentSession(): BrowserSession | undefined {
  return getIsolationScope().session as BrowserSession | undefined;
}

function markSessionCrashed(): void {
  const s = currentSession();
  if (s) s.crashed = true;
}

/**
 * Release health: a session per page load (and per navigation in single-page apps). Errors mark it errored,
 * uncaught ones crashed. Needs a release.
 */
export function browserSessionIntegration(options: { lifecycle?: "page" | "route" } = {}): Integration {
  const start = () => {
    const client = getClient();
    if (!client?.options.release || client.options.autoSessionTracking === false) return;
    const now = new Date().toISOString();
    const s: BrowserSession = {
      sid: uuid4(),
      init: true,
      started: now,
      timestamp: now,
      status: "ok",
      errors: 0,
      attrs: { release: client.options.release, environment: client.options.environment, user_agent: w?.navigator?.userAgent },
    };
    getIsolationScope().session = s;
    client.captureSession(s);
    s.init = false;
  };
  return {
    name: "BrowserSession",
    setup(client) {
      start();
      client.on("afterSendEvent", (event) => {
        if (event.type || (event.level !== "error" && event.level !== "fatal")) return;
        const s = currentSession();
        if (!s || s.status !== "ok") return;
        const handled = (event.exception?.values ?? []).every((x) => x.mechanism?.handled !== false);
        s.errors++;
        s.status = !handled || s.crashed ? "crashed" : "ok";
        s.timestamp = new Date().toISOString();
        client.captureSession({ ...s, status: s.status });
      });
      if (options.lifecycle === "route") on("history", (from, to) => {
        if (safe(() => new URL(from).pathname !== new URL(to).pathname)) start();
      });
    },
  };
}
