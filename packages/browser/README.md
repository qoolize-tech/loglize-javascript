# @loglize/browser

```bash
npm install @loglize/browser
```

```js
import * as Loglize from "@loglize/browser";

Loglize.init({
  dsn: "https://<key>@<ingest-host>/<project-id>",
  release: "web@1.4.2",
  tracesSampleRate: 0.2,
  integrations: [Loglize.feedbackIntegration()],
});
```

Without a bundler: `<script src="…/loglize.min.js"></script>` exposes `window.Loglize`.

- Uncaught errors and unhandled rejections, with click, console, fetch/XHR and navigation breadcrumbs.
- With a sample rate: a pageload span (with LCP, FCP, CLS, INP, TTFB), a navigation span per route change,
  `http.client` spans and `traceparent` on same-origin requests (`tracePropagationTargets` for others).
- Release health sessions, `Loglize.captureFeedback(...)` and an optional feedback button.
- Source maps: `loglize sourcemaps inject dist && loglize sourcemaps upload dist --release "$RELEASE"`.
