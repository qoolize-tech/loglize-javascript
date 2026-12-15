# Loglize SDKs for JavaScript

| Package | For |
|---|---|
| [`@loglize/browser`](packages/browser) | Web apps (any framework) |
| [`@loglize/node`](packages/node) | Node.js servers, workers, CLIs (Express, Nest, Fastify, Koa) |
| [`@loglize/replay`](packages/replay) | Session replay for web apps, with `@loglize/browser` |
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

## Session replay

```js
import * as Loglize from "@loglize/browser";
import { replayIntegration } from "@loglize/replay";

Loglize.init({
  dsn: "…",
  integrations: (defaults) => [...defaults, replayIntegration({ sessionSampleRate: 0.1, onErrorSampleRate: 1 })],
});
```

Text, inputs and media are masked by default (`maskAllText`, `maskAllInputs`, `blockAllMedia`); add the class
`loglize-unmask` to show an element's text. With `onErrorSampleRate` the last minute stays in the browser and is sent
only when an error happens. Replays appear under Session replays in the panel and on the issues they recorded.
