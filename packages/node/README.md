# @loglize/node

```bash
npm install @loglize/node
```

Load it before anything else (e.g. `instrument.js`, then `node --require ./instrument.js app.js`, or the first
import of your entry file):

```js
const Loglize = require("@loglize/node");

Loglize.init({
  dsn: process.env.LOGLIZE_DSN,
  release: process.env.APP_VERSION,
  tracesSampleRate: 0.2,
  enableLogs: true,
});
```

- Errors: uncaught exceptions, unhandled rejections, `Loglize.captureException(err)`.
- Every incoming HTTP request gets its own scope (`Loglize.setUser`, `setTag` stay with that request), a
  `http.server` span named after the route, and continues the caller's `traceparent`.
- Outgoing `http`/`https`/`fetch` calls: breadcrumbs, `http.client` spans, trace headers.
- Logs `Loglize.logger.info(...)`, metrics `Loglize.metrics.count(...)`, cron monitors `Loglize.withMonitor(...)`.
- Frameworks: `setupExpressErrorHandler(app)`, `nestExceptionFilter(BaseExceptionFilter)`,
  `setupFastifyErrorHandler(fastify)`, `koaErrorHandler()`.

Environment: `LOGLIZE_DSN`, `LOGLIZE_RELEASE`, `LOGLIZE_ENVIRONMENT`, `LOGLIZE_TRACES_SAMPLE_RATE`.
