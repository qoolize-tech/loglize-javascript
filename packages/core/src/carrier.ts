// The SDK's process- or page-wide state: the client, the global scope and how scopes follow async work.

import { Scope } from "./scope.js";
import { GLOBAL } from "./utils.js";

/**
 * How the current and isolation scopes follow async work. The default keeps a stack (enough in browsers, where a
 * page is one isolation scope); @loglize/node installs one built on AsyncLocalStorage.
 */
export interface AsyncContextStrategy {
  getScopes(): { scope: Scope; isolationScope: Scope };
  /** Runs cb with a fork of the current scope. */
  withScope<T>(cb: (scope: Scope) => T): T;
  /** Runs cb with the given scope as the current one. */
  withSetScope<T>(scope: Scope, cb: (scope: Scope) => T): T;
  /** Runs cb with a fork of the isolation scope (and of the current scope). */
  withIsolationScope<T>(cb: (isolationScope: Scope) => T): T;
  /** Runs cb with the given isolation scope. */
  withSetIsolationScope<T>(isolationScope: Scope, cb: (isolationScope: Scope) => T): T;
}

/** A stack strategy: scopes forked by withScope live for the callback's synchronous run and its promise. */
export function stackStrategy(): AsyncContextStrategy {
  let current = { scope: new Scope(), isolationScope: new Scope() };
  const run = <T>(next: typeof current, cb: () => T): T => {
    const prev = current;
    current = next;
    let result: T;
    try {
      result = cb();
    } catch (e) {
      current = prev;
      throw e;
    }
    if (result && typeof (result as { then?: unknown }).then === "function") {
      return (result as unknown as Promise<unknown>).then(
        (v) => {
          current = prev;
          return v;
        },
        (e) => {
          current = prev;
          throw e;
        },
      ) as unknown as T;
    }
    current = prev;
    return result;
  };
  return {
    getScopes: () => current,
    withScope: (cb) => {
      const scope = current.scope.clone();
      return run({ scope, isolationScope: current.isolationScope }, () => cb(scope));
    },
    withSetScope: (scope, cb) => run({ scope, isolationScope: current.isolationScope }, () => cb(scope)),
    withIsolationScope: (cb) => {
      const isolationScope = current.isolationScope.clone();
      return run({ scope: current.scope.clone(), isolationScope }, () => cb(isolationScope));
    },
    withSetIsolationScope: (isolationScope, cb) => run({ scope: current.scope.clone(), isolationScope }, () => cb(isolationScope)),
  };
}

export interface Carrier {
  version: string;
  client?: unknown;
  globalScope: Scope;
  strategy: AsyncContextStrategy;
  /** Values integrations keep across re-initialisation (e.g. patched globals). */
  stash: Record<string, unknown>;
}

const KEY = "__LOGLIZE__";

export function getCarrier(): Carrier {
  let c = GLOBAL[KEY] as Carrier | undefined;
  if (!c) {
    c = { version: "1", globalScope: new Scope(), strategy: stackStrategy(), stash: {} };
    GLOBAL[KEY] = c;
  }
  return c;
}

export function setAsyncContextStrategy(strategy: AsyncContextStrategy | undefined): void {
  getCarrier().strategy = strategy ?? stackStrategy();
}

export function getGlobalScope(): Scope {
  return getCarrier().globalScope;
}
export function getIsolationScope(): Scope {
  return getCarrier().strategy.getScopes().isolationScope;
}
export function getCurrentScope(): Scope {
  return getCarrier().strategy.getScopes().scope;
}
