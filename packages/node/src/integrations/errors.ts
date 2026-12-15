// Uncaught exceptions and unhandled promise rejections.

import { captureException, flush, getClient, getIsolationScope, type Integration } from "@loglize/core";

export interface UncaughtOptions {
  /** Exits the process after an uncaught exception (what Node does without the SDK). Default true when no other
   *  uncaughtException listener exists. */
  exitEvenIfOtherHandlersAreRegistered?: boolean;
  /** Called after the error is sent, instead of exiting. */
  onFatalError?: (error: Error) => void;
}

const FLUSH_MS = 2000;

export function onUncaughtExceptionIntegration(options: UncaughtOptions = {}): Integration {
  return {
    name: "OnUncaughtException",
    setupOnce() {
      let handling = false;
      const handler = (error: Error) => {
        if (handling) return;
        handling = true;
        const client = getClient();
        markCrashed();
        if (client) captureException(error, { mechanism: { type: "onuncaughtexception", handled: false } });
        const others = process.listeners("uncaughtException").filter((l) => l !== handler).length;
        const shouldExit = options.exitEvenIfOtherHandlersAreRegistered || others === 0;
        void flush(FLUSH_MS).then(() => {
          if (options.onFatalError) return options.onFatalError(error);
          if (shouldExit) {
            // Node's own message for an uncaught exception.
            console.error(error);
            process.exit(1);
          }
          handling = false;
        });
      };
      process.on("uncaughtException", handler);
    },
  };
}

export interface UnhandledRejectionOptions {
  /** "warn" (default): capture and print Node's warning. "strict": also exit like --unhandled-rejections=throw.
   *  "none": capture only. */
  mode?: "warn" | "strict" | "none";
}

export function onUnhandledRejectionIntegration(options: UnhandledRejectionOptions = {}): Integration {
  const mode = options.mode ?? "warn";
  return {
    name: "OnUnhandledRejection",
    setupOnce() {
      process.on("unhandledRejection", (reason: unknown) => {
        if (!getClient()) return;
        captureException(reason, { mechanism: { type: "onunhandledrejection", handled: false } });
        if (mode === "warn") {
          console.warn(
            "This error comes from an async function without a catch block, or a promise rejected without .catch():",
          );
          console.warn(reason);
        } else if (mode === "strict") {
          markCrashed();
          void flush(FLUSH_MS).then(() => process.exit(1));
        }
      });
    },
  };
}

function markCrashed(): void {
  const s = getIsolationScope() as unknown as { session?: { crashed?: boolean } };
  if (s.session) s.session.crashed = true;
}
