// Error handlers for web frameworks that catch errors before they reach the process: Express, Nest, Fastify, Koa.
// None of them is a dependency; each helper works with what the app already has.

import { captureException, getIsolationScope } from "@loglize/core";

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; statusCode?: unknown; getStatus?: () => unknown } | undefined;
  const s = typeof e?.getStatus === "function" ? e.getStatus() : (e?.status ?? e?.statusCode);
  return typeof s === "number" ? s : undefined;
}

/** Errors that are server faults: no status, or 5xx. 4xx (not found, validation) are left out. */
export function isServerError(err: unknown): boolean {
  const s = statusOf(err);
  return s === undefined || s >= 500;
}

function capture(err: unknown, type: string): void {
  if (!isServerError(err)) return;
  const id = captureException(err, { mechanism: { type, handled: false } });
  const s = getIsolationScope() as unknown as { session?: { errored?: boolean } };
  if (s.session && id) s.session.errored = true;
}

interface ExpressLike {
  use(fn: (err: unknown, req: unknown, res: unknown, next: (err?: unknown) => void) => void): unknown;
}

/** Express: call after all routes. Captures server errors and passes them on to the app's own handler. */
export function setupExpressErrorHandler(app: ExpressLike, options: { shouldHandleError?: (err: unknown) => boolean } = {}): void {
  app.use(function loglizeErrorHandler(err, _req, _res, next) {
    if (options.shouldHandleError ? options.shouldHandleError(err) : isServerError(err)) {
      captureException(err, { mechanism: { type: "express", handled: false } });
    }
    next(err);
  });
}

/**
 * Nest: a global filter class built on Nest's own BaseExceptionFilter, so responses stay as Nest makes them.
 *
 *   import { BaseExceptionFilter, HttpAdapterHost } from "@nestjs/core";
 *   const { httpAdapter } = app.get(HttpAdapterHost);
 *   app.useGlobalFilters(new (Loglize.nestExceptionFilter(BaseExceptionFilter))(httpAdapter));
 */
export function nestExceptionFilter<T extends new (...args: any[]) => { catch(exception: unknown, host: unknown): unknown }>(Base: T): T {
  return class LoglizeExceptionFilter extends Base {
    override catch(exception: unknown, host: unknown): unknown {
      capture(exception, "nestjs");
      return super.catch(exception, host);
    }
  };
}

interface FastifyLike {
  addHook(name: "onError", fn: (req: unknown, reply: unknown, error: unknown, done: () => void) => void): unknown;
}

/** Fastify: captures errors from route handlers and hooks. */
export function setupFastifyErrorHandler(fastify: FastifyLike): void {
  fastify.addHook("onError", (_req, _reply, error, done) => {
    capture(error, "fastify");
    done();
  });
}

/** Koa: the first middleware. */
export function koaErrorHandler() {
  return async function loglizeKoa(_ctx: unknown, next: () => Promise<unknown>): Promise<void> {
    try {
      await next();
    } catch (err) {
      capture(err, "koa");
      throw err;
    }
  };
}
