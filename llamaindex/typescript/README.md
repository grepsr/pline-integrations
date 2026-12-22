# LlamaIndex.TS Reader: pline.ai

Load web pages into [LlamaIndex.TS](https://ts.llamaindex.ai) `Document`s with
[pline.ai](https://pline.ai). Blocked pages, JavaScript rendering, retries and proxy escalation are
handled by pline.ai server-side.

```bash
npm install llamaindex-readers-pline @llamaindex/core
```

Requires Node.js 20+. `@llamaindex/core` (0.6.x) is a peer dependency, so the reader uses your
project's copy.

Get an API key from pline.ai and either pass it as `apiKey` or set it in the environment:

```bash
export PLINE_API_KEY=your-api-key
# optional, defaults to https://apix.pline.ai/v1
export PLINE_BASE_URL=https://apix.pline.ai/v1
```

## Usage

`PlineReader` supports the same five operations as the pline.ai MCP server and the Python
package. Pick one with `mode` and pass exactly one of `url`, `urls` or `query` to `loadData`, or
just a string: it is the URL in every mode except `search`, where it is the query.

| `mode`             | Input           | Endpoint                              | Documents              |
| ------------------ | --------------- | ------------------------------------- | ---------------------- |
| `scrape` (default) | `url` or `urls` | `POST /scrape`                        | one per page           |
| `batch_scrape`     | `urls`          | `POST /batch/scrape` (background job) | one per successful URL |
| `crawl`            | `url`           | `POST /crawl` (background job)        | one per crawled page   |
| `map`              | `url`           | `POST /map`                           | one per discovered URL |
| `search`           | `query`         | `GET /serp`                           | one per organic result |

```ts
import { PlineReader } from 'llamaindex-readers-pline';

// One page as Markdown (the default output for scrape / batch_scrape)
const docs = await new PlineReader().loadData('https://example.com/pricing');
// ...the same as loadData({ url: "https://example.com/pricing" })

// A JavaScript-heavy page, fetched from the US
const app = await new PlineReader({ params: { js_render: true, geolocation: 'US' } }).loadData({
  url: 'https://example.com/app',
});

// Many known URLs as one background job
const pages = await new PlineReader({ mode: 'batch_scrape' }).loadData({
  urls: ['https://example.com/a', 'https://example.com/b'],
});

// Follow links from a seed URL
const site = await new PlineReader({
  mode: 'crawl',
  params: { limit: 50, includePaths: ['^/blog/'] },
  waitTimeout: 1800,
}).loadData({ url: 'https://example.com' });

// Discover a site's URLs (use before a crawl to size it)
const urls = await new PlineReader({ mode: 'map', params: { limit: 500 } }).loadData({
  url: 'https://example.com',
});

// Web search: in search mode a string is the query
const results = await new PlineReader({
  mode: 'search',
  params: { num_results: 5, mode: 'fast' },
}).loadData('vector database benchmarks');
```

`lazyLoadData()` yields the same documents one at a time as an async generator.

### Build an index and query it

```ts
import { Settings, VectorStoreIndex } from 'llamaindex';
import { OpenAI, OpenAIEmbedding } from '@llamaindex/openai';
import { PlineReader } from 'llamaindex-readers-pline';

Settings.llm = new OpenAI({ model: 'gpt-4o-mini' });
Settings.embedModel = new OpenAIEmbedding();

const docs = await new PlineReader({ mode: 'crawl', params: { limit: 20 } }).loadData({
  url: 'https://example.com/docs',
});
const index = await VectorStoreIndex.fromDocuments(docs);
const response = await index.asQueryEngine().query({ query: 'What plans are offered?' });
console.log(response.toString());
```

### In an ingestion pipeline (RAG)

`IngestionPipeline` calls `loadData()` with no arguments, so give the reader its input up front
with the `input` option. Each page's URL is its `id_` and its metadata holds no per-request
values, so re-running the pipeline on unchanged pages skips them:

```ts
import {
  DocStoreStrategy,
  IngestionPipeline,
  SentenceSplitter,
  SimpleDocumentStore,
} from 'llamaindex';

const pipeline = new IngestionPipeline({
  reader: new PlineReader({
    mode: 'crawl',
    params: { limit: 100 },
    input: { url: 'https://example.com/docs' },
  }),
  transformations: [new SentenceSplitter({ chunkSize: 512, chunkOverlap: 50 }), embedModel],
  docStore: new SimpleDocumentStore(),
  docStoreStrategy: DocStoreStrategy.DUPLICATES_ONLY,
});
const nodes = await pipeline.run(); // run again later: unchanged pages are skipped
```

See [`examples/rag.ts`](https://github.com/grepsr/pline-integrations/blob/main/llamaindex/typescript/examples/rag.ts) for a complete runnable example with local embeddings.

## Options

| Option                   | Default                                        | Meaning                                                      |
| ------------------------ | ---------------------------------------------- | ------------------------------------------------------------ |
| `apiKey`                 | `PLINE_API_KEY`                                | pline.ai API key                                             |
| `baseUrl`                | `PLINE_BASE_URL` or `https://apix.pline.ai/v1` | API base URL                                                 |
| `mode`                   | `"scrape"`                                     | see the table above                                          |
| `params`                 | `{}`                                           | endpoint options, sent unchanged (see below)                 |
| `pollInterval`           | `5`                                            | seconds between status checks for crawl / batch_scrape jobs  |
| `waitTimeout`            | `3600`                                         | max seconds to wait for a job; `null` waits forever          |
| `includeRequestMetadata` | `false`                                        | also keep per-request fields in metadata (see below)         |
| `input`                  | none                                           | default `loadData()` input, for `IngestionPipeline`          |
| `client`                 | none                                           | a pre-built `PlineClient` (custom `fetch`, timeout, retries) |

`params` is sent to the endpoint unchanged, in the casing the API expects. Unknown or mis-cased
fields are rejected by the API with a `422` naming the field.

| Mode                     | Casing                                    | Common options                                                                                                                              |
| ------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `scrape`, `batch_scrape` | snake_case                                | `output`, `js_render`, `proxy_strategy`, `only_main_content`, `geolocation`, `session_id`, `actions`, `timeout`, `wait_selector`, `wait_ms` |
| `crawl`                  | camelCase (nested `scrape` is snake_case) | `limit`, `includePaths`, `excludePaths`, `maxDiscoveryDepth`, `sitemap`, `crawlEntireDomain`, `allowSubdomains`, `output`, `scrape`         |
| `map`                    | camelCase                                 | `limit`, `sitemap`, `includeSubdomains`, `ignoreQueryParameters`, `timeout`                                                                 |
| `search`                 | snake_case                                | `num_results`, `country`, `language`, `tbs`, `device`, `mode`, `output`                                                                     |

The full list is in the [pline.ai API reference](https://apidocs.pline.ai/). Tips from pline.ai:
leave `js_render` and `proxy_strategy` unset so the service decides, and prefer Markdown output for
LLM input.

### Same behaviour as the Python package

[`llama-index-readers-pline`](https://pypi.org/project/llama-index-readers-pline/) (PyPI) behaves the same way: same modes, defaults, document
ids, metadata keys and skip rules. Option names follow each language's convention:

| Python                                          | TypeScript                                     |
| ----------------------------------------------- | ---------------------------------------------- |
| `api_key`, `base_url`                           | `apiKey`, `baseUrl`                            |
| `poll_interval`, `wait_timeout` (seconds)       | `pollInterval`, `waitTimeout` (seconds)        |
| `include_request_metadata`                      | `includeRequestMetadata`                       |
| `load_data(url=…)`                              | `loadData({ url })`                            |
| `load_data("…")` (URL, or query in search mode) | `loadData("…")` (URL, or query in search mode) |
| `ReaderConfig(reader, reader_kwargs={...})`     | `new PlineReader({ input: {...} })`            |

### Document metadata

Every document has `source: "pline"`, `mode` and `url`, plus stable fields from the endpoint
(`final_url`, `status`, `title`, ...). Metadata keys are snake_case, identical to the Python package.
Page documents (scrape, batch_scrape, crawl) use the URL as `id_`; map and search results use
`pline-map:<url>` and `pline-search:<url>`.

Per-request fields (`request_id`, `session_id`, `credits_used`, `job_id`, tiers, screenshot URLs)
differ on every call, which would change `Document.hash` and make pipelines re-embed unchanged
pages, so they are left out by default. Pass `includeRequestMetadata: true` to keep them (for
example to quote `request_id` to pline.ai support); they are still excluded from embeddings and
LLM prompts.

### Errors

- `PlineAPIError`: the API returned an error status (`statusCode`, `detail`, `requestId`), for
  example `403 API_KEY_NOT_AUTHORIZED` or `429` once retries are used up.
- `PlineJobError`: a crawl / batch job failed, was cancelled or exceeded `waitTimeout` (the job
  keeps running server-side; `error.job.id` lets you fetch it later).
- `PlineError`: base class; also raised when a scraped target page itself returned 4xx/5xx, on
  network failures (with the underlying code, such as `ETIMEDOUT`), and when a job's result
  download fails.

In `batch_scrape` and `crawl` modes, pages whose target returned 4xx/5xx (or that pline.ai could
not fetch) are skipped with a warning instead of failing the whole load. 429 and 503 responses are
retried twice with backoff before an error is raised.

## Using the client directly

`PlineClient` is a thin wrapper over the HTTP API, useful for job control the reader does not do:

```ts
import { PlineClient } from 'llamaindex-readers-pline';

const client = new PlineClient();
const started = await client.startCrawl('https://example.com', { limit: 100 });
const status = await client.getJob('crawl', started.id);
await client.cancelJob('crawl', started.id);
```

Pass `fetch` to `PlineClient` to use a custom fetch (a proxy agent, another runtime, tests).

## Troubleshooting

- **`fetch failed (ETIMEDOUT)` although the network works.** Node's `fetch` gives each address only
  250 ms to connect, which is too short on high-latency connections. Raise it with
  `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=1000`, or call
  `net.setDefaultAutoSelectFamilyAttemptTimeout(1000)` at startup.
- **"llamaindex was already imported. This breaks constructor checks".** LlamaIndex.TS prints this
  when two `@llamaindex/core` versions load, which happens with `llamaindex@0.12.1` (it pins core
  0.6.22) next to any current `@llamaindex/*` package (core 0.6.23), with or without this reader.
  Ingestion, indexing and retrieval with this reader were verified to work despite it.

## Development

```bash
npm install       # development tools need Node 22+
npm test          # vitest, all HTTP mocked
npm run fix       # format with Prettier, then fix what ESLint can
npm run check     # format check, lint, typecheck, tests and build: what CI runs
```

## License

[MIT](https://github.com/grepsr/pline-integrations/blob/main/llamaindex/typescript/LICENSE)
