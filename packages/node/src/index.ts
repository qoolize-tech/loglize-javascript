// @loglize/node: Loglize for Node.js (servers, workers, CLIs). Call init() before anything else is loaded.

import { Client, initAndBind, SDK_VERSION, isInApp, type ClientOptions, type Event, type Integration } from "@loglize/core";
import * as os from "node:os";
import { installAsyncContext } from "./async.js";
import { consoleIntegration, contextLinesIntegration, nodeContextIntegration } from "./integrations/context.js";
import { onUncaughtExceptionIntegration, onUnhandledRejectionIntegration } from "./integrations/errors.js";
import { httpIntegration } from "./integrations/http.js";
import { makeNodeTransport, type NodeTransportOptions } from "./transport.js";

export * from "@loglize/core";
export { httpIntegration, type HttpOptions } from "./integrations/http.js";
export { onUncaughtExceptionIntegration, onUnhandledRejectionIntegration } from "./integrations/errors.js";
export { nodeContextIntegration, contextLinesIntegration, consoleIntegration } from "./integrations/context.js";
export { setupExpressErrorHandler, nestExceptionFilter, setupFastifyErrorHandler, koaErrorHandler, isServerError } from "./frameworks.js";
export { makeNodeTransport } from "./transport.js";

export interface NodeOptions extends ClientOptions {
  transportOptions?: NodeTransportOptions;
  /** Paths whose frames are not the app's own, beyond node_modules. */
  inAppExclude?: string[];
}

/** Frames under the app's directory are in-app; node_modules and Node internals are not. */
function inAppIntegration(exclude: string[] = []): Integration {
  return {
    name: "InApp",
    processEvent(event: Event) {
      for (const ex of event.exception?.values ?? []) {
        for (const f of ex.stacktrace?.frames ?? []) {
          const file = f.filename ?? "";
          f.in_app = isInApp(file) && !exclude.some((p) => file.includes(p));
          const m = /node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)/.exec(file);
          if (m) f.module = m[1].replace(/\\/g, "/");
        }
      }
      return event;
    },
  };
}

export function getDefaultIntegrations(options: NodeOptions = {}): Integration[] {
  return [
    inAppIntegration(options.inAppExclude),
    onUncaughtExceptionIntegration(),
    onUnhandledRejectionIntegration(),
    nodeContextIntegration(),
    contextLinesIntegration(),
    consoleIntegration(),
    httpIntegration(),
  ];
}

export class NodeClient extends Client {}

/**
 * Starts Loglize:
 *
 *   const Loglize = require("@loglize/node");
 *   Loglize.init({ dsn: process.env.LOGLIZE_DSN, release: process.env.APP_VERSION, tracesSampleRate: 0.2 });
 */
export function init(options: NodeOptions = {}): NodeClient | undefined {
  const env = process.env;
  const o: NodeOptions = {
    ...options,
    dsn: options.dsn ?? env.LOGLIZE_DSN,
    release: options.release ?? env.LOGLIZE_RELEASE,
    environment: options.environment ?? env.LOGLIZE_ENVIRONMENT ?? (env.NODE_ENV && env.NODE_ENV !== "production" ? env.NODE_ENV : "production"),
    serverName: options.serverName ?? os.hostname(),
    _platform: "node",
    _sdk: { name: "loglize.javascript.node", version: SDK_VERSION, packages: [{ name: "npm:@loglize/node", version: SDK_VERSION }] },
    _defaultIntegrations: getDefaultIntegrations(options),
    transport: options.transport ?? makeNodeTransport(options.transportOptions),
  };
  if (env.LOGLIZE_TRACES_SAMPLE_RATE && o.tracesSampleRate === undefined && !o.tracesSampler) {
    const r = Number(env.LOGLIZE_TRACES_SAMPLE_RATE);
    if (r >= 0 && r <= 1) o.tracesSampleRate = r;
  }
  if (!o.dsn) {
    if (o.debug) console.warn("[Loglize] no DSN: nothing is sent (set LOGLIZE_DSN or pass dsn).");
  }
  installAsyncContext();
  return initAndBind(NodeClient, o) as NodeClient;
}
