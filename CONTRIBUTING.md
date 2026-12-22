# How to contribute

Open a pull request against this fork for anything about the Cloudflare version. Changes that also apply to the
Google Cloud version (languages, extraction, SCIP, agents) are better sent to
[cloudspannerecosystem/spannercg](https://github.com/cloudspannerecosystem/spannercg), which has its own contributor
agreement; this fork can then merge them.

## Run the tests

```bash
npm ci && npm ci --prefix worker
npm run build
npm test
```

The tests start their own local Worker, so they need Node.js 22.19 or later and no Cloudflare account.
