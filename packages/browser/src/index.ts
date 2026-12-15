// @loglize/browser: Loglize for web apps. Call init() as early as possible.

import { Client, initAndBind, SDK_VERSION, type ClientOptions, type Integration } from "@loglize/core";
import { breadcrumbsIntegration, browserSessionIntegration, globalHandlersIntegration, httpContextIntegration } from "./integrations.js";
import { makeFetchTransport } from "./transport.js";

export * from "@loglize/core";
export { breadcrumbsIntegration, browserSessionIntegration, globalHandlersIntegration, httpContextIntegration, elementPath } from "./integrations.js";
export { browserTracingIntegration, defaultRouteName, type BrowserTracingOptions } from "./tracing.js";
export { feedbackIntegration, openFeedback, type FeedbackOptions } from "./feedback.js";
export { makeFetchTransport } from "./transport.js";

import { browserTracingIntegration } from "./tracing.js";

export type BrowserOptions = ClientOptions;

export function getDefaultIntegrations(options: BrowserOptions = {}): Integration[] {
  const list = [globalHandlersIntegration(), breadcrumbsIntegration(), httpContextIntegration(), browserSessionIntegration()];
  // Tracing is on by default when a sample rate or sampler is set.
  if (typeof options.tracesSampleRate === "number" || options.tracesSampler) list.push(browserTracingIntegration());
  return list;
}

/** Errors that browsers and extensions produce and that no app can fix. */
const DEFAULT_IGNORE: (string | RegExp)[] = [
  /^ResizeObserver loop (limit exceeded|completed with undelivered notifications)/,
  /^Script error\.?$/,
  "Non-Error promise rejection captured with value: Object Not Found Matching Id",
  /^Can't find variable: (_AutofillCallbackHandler|gCrWeb)/,
];
const DEFAULT_DENY_URLS: RegExp[] = [/^(chrome|moz|safari|safari-web|edge)-extension:\/\//, /^webkit-masked-url:/];

export class BrowserClient extends Client {}

/**
 * Starts Loglize:
 *
 *   import * as Loglize from "@loglize/browser";
 *   Loglize.init({ dsn: "https://<key>@<ingest-host>/<project>", release: "web@1.4.2", tracesSampleRate: 0.2 });
 */
export function init(options: BrowserOptions = {}): BrowserClient | undefined {
  const o: BrowserOptions = {
    ...options,
    ignoreErrors: [...DEFAULT_IGNORE, ...(options.ignoreErrors ?? [])],
    denyUrls: [...DEFAULT_DENY_URLS, ...(options.denyUrls ?? [])],
    _platform: "javascript",
    _sdk: { name: "loglize.javascript.browser", version: SDK_VERSION, packages: [{ name: "npm:@loglize/browser", version: SDK_VERSION }] },
    _defaultIntegrations: getDefaultIntegrations(options),
    transport: options.transport ?? makeFetchTransport(),
  };
  if (typeof window !== "undefined") {
    const w = window as unknown as { chrome?: { runtime?: { id?: string } }; browser?: { runtime?: { id?: string } } };
    // Inside a browser extension the page is not the extension's: do nothing unless asked explicitly.
    if ((w.chrome?.runtime?.id || w.browser?.runtime?.id) && options.enabled === undefined) {
      console.warn("[Loglize] running in a browser extension: the SDK stays off (pass enabled: true to use it there).");
      o.enabled = false;
    }
  }
  return initAndBind(BrowserClient, o) as BrowserClient;
}
