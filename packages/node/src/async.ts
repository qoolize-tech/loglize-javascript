// Scopes that follow async work with AsyncLocalStorage: each request (isolation scope) and each withScope keeps
// its data across awaits, timers and callbacks.

import { getCarrier, Scope, type AsyncContextStrategy } from "@loglize/core";
import { AsyncLocalStorage } from "node:async_hooks";

interface Scopes {
  scope: Scope;
  isolationScope: Scope;
}

export function asyncLocalStorageStrategy(): AsyncContextStrategy {
  const als = new AsyncLocalStorage<Scopes>();
  const root: Scopes = { scope: new Scope(), isolationScope: new Scope() };
  const get = () => als.getStore() ?? root;
  return {
    getScopes: get,
    withScope: (cb) => {
      const cur = get();
      const scope = cur.scope.clone();
      return als.run({ scope, isolationScope: cur.isolationScope }, () => cb(scope));
    },
    withSetScope: (scope, cb) => als.run({ scope, isolationScope: get().isolationScope }, () => cb(scope)),
    withIsolationScope: (cb) => {
      const cur = get();
      const isolationScope = cur.isolationScope.clone();
      return als.run({ scope: cur.scope.clone(), isolationScope }, () => cb(isolationScope));
    },
    withSetIsolationScope: (isolationScope, cb) => als.run({ scope: get().scope.clone(), isolationScope }, () => cb(isolationScope)),
  };
}

export function installAsyncContext(): void {
  const c = getCarrier();
  if (!c.stash.nodeAsync) {
    c.stash.nodeAsync = asyncLocalStorageStrategy();
  }
  c.strategy = c.stash.nodeAsync as AsyncContextStrategy;
}
