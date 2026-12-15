# @loglize/cli

Adds debug ids to JavaScript builds and uploads their source maps to Loglize, so minified stack traces show your
original source.

```bash
npm install --save-dev @loglize/cli

npx loglize sourcemaps inject dist
LOGLIZE_URL=https://<ingest-host>/ LOGLIZE_ORG=<org> LOGLIZE_PROJECT=<project> LOGLIZE_AUTH_TOKEN=<CI token> \
  npx loglize sourcemaps upload --release "$APP_VERSION" dist
```

`inject` writes a debug id into every built file that has a source map (and into the map); running it twice changes
nothing. `upload` sends the files with their maps; the release name is optional, the debug ids are enough. Create the
CI token in the panel under Settings → Tokens. Node 20 or newer, no dependencies.

MIT
