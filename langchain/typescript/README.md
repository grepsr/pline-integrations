# langchain-pline (LangChain.js)

LangChain.js integration for [pline.ai](https://pline.ai): a **document loader** for RAG pipelines
and **agent tools** to scrape, batch scrape, crawl, map and search the web. Blocked pages, JavaScript
rendering, retries and proxy escalation are handled by pline.ai server-side.

```bash
npm install langchain-pline @langchain/core
```

Requires Node.js 20+. `@langchain/core` (1.x) is a peer dependency, so the package uses your
project's copy.

Get an API key from pline.ai and either pass it as `apiKey` or set it in the environment:

```bash
export PLINE_API_KEY=your-api-key
# optional, defaults to https://apix.pline.ai/v1
export PLINE_BASE_URL=https://apix.pline.ai/v1
```

## Document loader

`PlineLoader` supports the same five operations as the pline.ai MCP server and the other pline
packages. Pick one with `mode` and give it exactly one input: `url`, `urls` or `query`, or just a
string, which is the URL in every mode except `search`, where it is the query.

| `mode`             | Input           | Endpoint                              | Documents              |
| ------------------ | --------------- | ------------------------------------- | ---------------------- |
| `scrape` (default) | `url` or `urls` | `POST /scrape`                        | one per page           |
| `batch_scrape`     | `urls`          | `POST /batch/scrape` (background job) | one per successful URL |
| `crawl`            | `url`           | `POST /crawl` (background job)        | one per crawled page   |
| `map`              | `url`           | `POST /map`                           | one per discovered URL |
| `search`           | `query`         | `GET /serp`                           | one per organic result |

```ts
import { PlineLoader } from 'langchain-pline';

// One page as Markdown (the default output for scrape / batch_scrape)
const docs = await new PlineLoader('https://example.com/pricing').load();
// ...the same as new PlineLoader({ url: 'https://example.com/pricing' })

// A JavaScript-heavy page, fetched from the US
const app = await new PlineLoader('https://example.com/app', {
  params: { js_render: true, geolocation: 'US' },
}).load();

// Many known URLs as one background job
const pages = await new PlineLoader({
  urls: ['https://example.com/a', 'https://example.com/b'],
  mode: 'batch_scrape',
}).load();

// Follow links from a seed URL
const site = await new PlineLoader('https://example.com', {
  mode: 'crawl',
  params: { limit: 50, includePaths: ['^/blog/'] },
  waitTimeout: 1800,
}).load();

// Discover a site's URLs (use before a crawl to size it)
const urls = await new PlineLoader('https://example.com', {
  mode: 'map',
  params: { limit: 500 },
}).load();

// Web search: in search mode a string is the query
const results = await new PlineLoader('vector database benchmarks', {
  mode: 'search',
  params: { num_results: 5 },
}).load();
```

`lazyLoad()` yields the same documents one at a time as an async generator.

### RAG: build a vector store and keep it in sync

Each page's URL is its document `id` and its metadata holds no per-request values, so LangChain's
indexing API skips unchanged pages and updates changed ones:

```ts
import { index } from '@langchain/core/indexing';
import { InMemoryRecordManager } from '@langchain/community/indexes/memory';
import { MemoryVectorStore } from '@langchain/classic/vectorstores/memory';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { PlineLoader } from 'langchain-pline';

const docs = await new PlineLoader('https://example.com/docs', {
  mode: 'crawl',
  params: { limit: 50 },
}).load();
const chunks = await new RecursiveCharacterTextSplitter({
  chunkSize: 1000,
  chunkOverlap: 100,
}).splitDocuments(docs);

// Any LangChain vector store and embeddings; use a SQL/Postgres record manager to persist.
const vectorStore = new MemoryVectorStore(embeddings);
const recordManager = new InMemoryRecordManager();
await recordManager.createSchema();

await index({
  docsSource: chunks,
  recordManager,
  vectorStore,
  options: { cleanup: 'incremental', sourceIdKey: 'source' },
});
// run it again later: unchanged pages are skipped, changed pages are re-embedded

const retriever = vectorStore.asRetriever(3);
await retriever.invoke('What plans are offered?');
```

See [`examples/rag.ts`](https://github.com/grepsr/pline-integrations/blob/main/langchain/typescript/examples/rag.ts) for a complete runnable example with local embeddings.

### Loader options

| Option                   | Default                                        | Meaning                                                      |
| ------------------------ | ---------------------------------------------- | ------------------------------------------------------------ |
| `apiKey`                 | `PLINE_API_KEY`                                | pline.ai API key                                             |
| `baseUrl`                | `PLINE_BASE_URL` or `https://apix.pline.ai/v1` | API base URL                                                 |
| `mode`                   | `"scrape"`                                     | see the table above                                          |
| `params`                 | `{}`                                           | endpoint options, sent unchanged (see below)                 |
| `pollInterval`           | `5`                                            | seconds between status checks for crawl / batch_scrape jobs  |
| `waitTimeout`            | `3600`                                         | max seconds to wait for a job; `null` waits forever          |
| `includeRequestMetadata` | `false`                                        | also keep per-request fields in metadata (see below)         |
| `client`                 | none                                           | a pre-built `PlineClient` (custom `fetch`, timeout, retries) |

`params` is sent to the endpoint unchanged, in the casing the API expects. Unknown or mis-cased
fields are rejected by the API with a `422` naming the field.

| Mode                     | Casing                                    | Common options                                                                                                                              |
| ------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `scrape`, `batch_scrape` | snake_case                                | `output`, `js_render`, `proxy_strategy`, `only_main_content`, `geolocation`, `session_id`, `actions`, `timeout`, `wait_selector`, `wait_ms` |
| `crawl`                  | camelCase (nested `scrape` is snake_case) | `limit`, `includePaths`, `excludePaths`, `maxDiscoveryDepth`, `sitemap`, `crawlEntireDomain`, `allowSubdomains`, `output`, `scrape`         |
| `map`                    | camelCase                                 | `limit`, `sitemap`, `includeSubdomains`, `ignoreQueryParameters`, `timeout`                                                                 |
| `search`                 | snake_case                                | `num_results`, `country`, `language`, `tbs`, `device`, `mode`, `output`                                                                     |

The full list is in the [pline.ai API reference](https://apidocs.pline.ai/).

### Document metadata

Every document has `source` (the page URL, LangChain's convention, used by the indexing API's
`sourceIdKey`), `url`, `mode`, and the endpoint's stable fields (`final_url`, `status`, `title`,
...). Metadata keys are snake_case and identical to the Python package. Page documents use the URL as
`id`; map and search results use `pline-map:<url>` and `pline-search:<url>`.

Per-request fields (`request_id`, `session_id`, `credits_used`, `job_id`, tiers, screenshot URLs)
differ on every call. The indexing API hashes metadata, so keeping them would make every page look
changed; they are left out by default. Pass `includeRequestMetadata: true` to keep them.

## Agent tools

| Tool               | Name                 | Agent arguments                                                      | Returns (JSON)                                               |
| ------------------ | -------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------ |
| `PlineScrape`      | `pline_scrape`       | `url`, `js_render`, `only_main_content`, `geolocation`               | the page: `url`, `final_url`, `status`, `content` (Markdown) |
| `PlineBatchScrape` | `pline_batch_scrape` | `urls` (1-100), `js_render`, `only_main_content`                     | one page per fetched URL                                     |
| `PlineCrawl`       | `pline_crawl`        | `url`, `limit` (1-100, default 10), `include_paths`, `exclude_paths` | one page per crawled URL, with `title`                       |
| `PlineMap`         | `pline_map`          | `url`, `limit` (1-5000, default 100)                                 | `url`, `title`, `description`, `type` per page               |
| `PlineSearch`      | `pline_search`       | `query`, `num_results` (default 5), `country`, `language`, `tbs`     | `url`, `title`, `snippet`, `domain`, `position` per result   |

Names, arguments and results are the same as in the Python package.

```ts
import { createAgent } from 'langchain';
import { PlineCrawl, PlineMap, PlineScrape, PlineSearch } from 'langchain-pline';

const agent = createAgent({
  model: 'anthropic:claude-sonnet-5-5',
  tools: [new PlineSearch(), new PlineScrape(), new PlineMap(), new PlineCrawl()],
});
await agent.invoke({
  messages: [{ role: 'user', content: 'What does pline.ai charge per page?' }],
});
```

Every tool takes `apiKey`, `baseUrl`, `params` (endpoint options applied to every call, e.g.
`new PlineScrape({ params: { proxy_strategy: "basic" } })`) and `maxChars` (page content per page,
60,000 by default like the pline.ai MCP server; cut pages carry `truncated: true` and `total_chars`).
Crawl and batch tools also take `pollInterval` and `waitTimeout`. Search uses pline.ai's `fast` mode
(1 credit) unless `params` says otherwise.

pline.ai errors (bad key, rate limit, failed job) are thrown. Agents built with `createAgent` (or
LangGraph's `ToolNode`) return them to the model as error tool messages, so the run continues.

## Errors

- `PlineAPIError`: the API returned an error status (`statusCode`, `detail`, `requestId`), for
  example `403 API_KEY_NOT_AUTHORIZED` or `429` once retries are used up.
- `PlineJobError`: a crawl / batch job failed, was cancelled or exceeded `waitTimeout` (the job
  keeps running server-side; `error.job.id` lets you fetch it later).
- `PlineError`: base class; also raised when a scraped target page itself returned 4xx/5xx, on
  network failures (with the underlying code, such as `ETIMEDOUT`), and when a job's result
  download fails.

In `batch_scrape` and `crawl` modes, pages whose target returned 4xx/5xx (or that pline.ai could not
fetch) are skipped with a warning instead of failing the whole load. 429 and 503 responses are
retried twice with backoff before an error is raised.

## Using the client directly

```ts
import { PlineClient } from 'langchain-pline';

const client = new PlineClient();
const started = await client.startCrawl('https://example.com', { limit: 100 });
const status = await client.getJob('crawl', started.id);
await client.cancelJob('crawl', started.id);
```

## Troubleshooting

- **`fetch failed (ETIMEDOUT)` although the network works.** Node's `fetch` gives each address only
  250 ms to connect, which is too short on high-latency connections. Raise it with
  `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=1000`, or call
  `net.setDefaultAutoSelectFamilyAttemptTimeout(1000)` at startup.

## Development

```bash
npm install       # development tools need Node 22+
npm test          # vitest, all HTTP mocked
npm run fix       # format with Prettier, then fix what ESLint can
npm run check     # format check, lint, typecheck, tests and build: what CI runs
python3 ../../scripts/check_client_sync.py   # src/client.ts must match the LlamaIndex TS package's
```

`src/client.ts` is shared with `llamaindex/typescript` as a copy (only `USER_AGENT` differs); change
both together.

## Publishing

```bash
npm version patch   # or minor / major
npm publish         # runs typecheck, tests and build first (prepublishOnly)
```

## License

[MIT](https://github.com/grepsr/pline-integrations/blob/main/langchain/typescript/LICENSE)
