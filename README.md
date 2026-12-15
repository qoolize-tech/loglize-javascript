# Loglize SDKs for JavaScript

| Package | For |
|---|---|
| [`@loglize/browser`](packages/browser) | Web apps (any framework) |
| [`@loglize/node`](packages/node) | Node.js servers, workers, CLIs (Express, Nest, Fastify, Koa) |
| [`@loglize/core`](packages/core) | Shared by both; not installed on its own |

```js
import * as Loglize from "@loglize/browser"; // or require("@loglize/node")

Loglize.init({
  dsn: "https://<key>@<ingest-host>/<project-id>",
  release: "web@1.4.2",
  environment: "production",
  tracesSampleRate: 0.2,
  enableLogs: true,
});
```

What the SDKs send and how is in the Loglize protocol (loglize-platform `docs/PROTOCOL.md`).

## Development

```bash
npm install
npm test          # builds, then runs every package's tests (node:test)
```

MIT licence.
