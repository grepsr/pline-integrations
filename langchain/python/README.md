# langchain-pline

LangChain integration for [pline.ai](https://pline.ai): a **document loader** for RAG pipelines and
**agent tools** to scrape, batch scrape, crawl, map and search the web. Blocked pages, JavaScript
rendering, retries and proxy escalation are handled by pline.ai server-side.

```bash
pip install -U langchain-pline
```

Get an API key from pline.ai and either pass it as `api_key` or set it in the environment:

```bash
export PLINE_API_KEY=your-api-key
# optional, defaults to https://apix.pline.ai/v1
export PLINE_BASE_URL=https://apix.pline.ai/v1
```

## Document loader

`PlineLoader` supports the same five operations as the pline.ai MCP server and the LlamaIndex
packages. Pick one with `mode` and give it exactly one input: `url`, `urls` or `query`, or a single
value without a keyword, which is the URL in every mode except `search`, where it is the query.

| `mode` | Input | Endpoint | Documents |
|---|---|---|---|
| `scrape` (default) | `url` or `urls` | `POST /scrape` | one per page |
| `batch_scrape` | `urls` | `POST /batch/scrape` (background job) | one per successful URL |
| `crawl` | `url` | `POST /crawl` (background job) | one per crawled page |
| `map` | `url` | `POST /map` | one per discovered URL |
| `search` | `query` | `GET /serp` | one per organic result |

```python
from langchain_pline import PlineLoader

# One page as Markdown (the default output for scrape / batch_scrape)
docs = PlineLoader("https://example.com/pricing").load()

# A JavaScript-heavy page, fetched from the US
docs = PlineLoader(
    "https://example.com/app", params={"js_render": True, "geolocation": "US"}
).load()

# Many known URLs as one background job
docs = PlineLoader(
    urls=["https://example.com/a", "https://example.com/b"], mode="batch_scrape"
).load()

# Follow links from a seed URL
docs = PlineLoader(
    "https://example.com",
    mode="crawl",
    params={"limit": 50, "includePaths": ["^/blog/"]},
    wait_timeout=1800,
).load()

# Discover a site's URLs (use before a crawl to size it)
docs = PlineLoader("https://example.com", mode="map", params={"limit": 500}).load()

# Web search: in search mode a value without a keyword is the query
docs = PlineLoader(
    "vector database benchmarks", mode="search", params={"num_results": 5}
).load()
```

`lazy_load()`, `aload()` and `alazy_load()` work as on any LangChain loader.

### RAG: build a vector store and keep it in sync

Each page's URL is its document `id` and its metadata holds no per-request values, so LangChain's
indexing API skips unchanged pages and updates changed ones:

```python
from langchain_core.indexing import InMemoryRecordManager, index
from langchain_core.vectorstores import InMemoryVectorStore
from langchain_pline import PlineLoader
from langchain_text_splitters import RecursiveCharacterTextSplitter

docs = PlineLoader(
    "https://example.com/docs", mode="crawl", params={"limit": 50}
).load()
chunks = RecursiveCharacterTextSplitter(
    chunk_size=1000, chunk_overlap=100
).split_documents(docs)

# Any LangChain vector store and embeddings; use SQLRecordManager to persist the records.
vector_store = InMemoryVectorStore(embeddings)
record_manager = InMemoryRecordManager("pline-docs")
record_manager.create_schema()

index(
    chunks,
    record_manager,
    vector_store,
    cleanup="incremental",
    source_id_key="source",
    key_encoder="sha256",
)
# run it again later: unchanged pages are skipped, changed pages are re-embedded

retriever = vector_store.as_retriever(search_kwargs={"k": 3})
retriever.invoke("What plans are offered?")
```

See [`examples/rag.py`](https://github.com/grepsr/pline-integrations/blob/main/langchain/python/examples/rag.py) for a complete runnable example with local embeddings.

### Loader options

| Option | Default | Meaning |
|---|---|---|
| `api_key` | `PLINE_API_KEY` | pline.ai API key |
| `base_url` | `PLINE_BASE_URL` or `https://apix.pline.ai/v1` | API base URL |
| `mode` | `"scrape"` | see the table above |
| `params` | `{}` | endpoint options, sent unchanged (see below) |
| `poll_interval` | `5` | seconds between status checks for crawl / batch_scrape jobs |
| `wait_timeout` | `3600` | max seconds to wait for a job; `None` waits forever |
| `include_request_metadata` | `False` | also keep per-request fields in metadata (see below) |
| `client` | none | a pre-built `PlineClient` |

`params` is sent to the endpoint unchanged, in the casing the API expects. Unknown or mis-cased
fields are rejected by the API with a `422` naming the field.

| Mode | Casing | Common options |
|---|---|---|
| `scrape`, `batch_scrape` | snake_case | `output`, `js_render`, `proxy_strategy`, `only_main_content`, `geolocation`, `session_id`, `actions`, `timeout`, `wait_selector`, `wait_ms` |
| `crawl` | camelCase (nested `scrape` is snake_case) | `limit`, `includePaths`, `excludePaths`, `maxDiscoveryDepth`, `sitemap`, `crawlEntireDomain`, `allowSubdomains`, `output`, `scrape` |
| `map` | camelCase | `limit`, `sitemap`, `includeSubdomains`, `ignoreQueryParameters`, `timeout` |
| `search` | snake_case | `num_results`, `country`, `language`, `tbs`, `device`, `mode`, `output` |

The full list is in the [pline.ai API reference](https://apidocs.pline.ai/).

### Document metadata

Every document has `source` (the page URL, LangChain's convention, used by the indexing API's
`source_id_key`), `url` (the same URL, matching the LlamaIndex packages), `mode`, and the endpoint's
stable fields (`final_url`, `status`, `title`, ...). Page documents (scrape, batch_scrape, crawl) use
the URL as `id`; map and search results use `pline-map:<url>` and `pline-search:<url>`.

Per-request fields (`request_id`, `session_id`, `credits_used`, `job_id`, tiers, screenshot URLs)
differ on every call. The indexing API hashes metadata, so keeping them would make every page look
changed; they are left out by default. Pass `include_request_metadata=True` to keep them (for
example to quote `request_id` to pline.ai support).

## Agent tools

| Tool | Name | Agent arguments | Returns |
|---|---|---|---|
| `PlineScrape` | `pline_scrape` | `url`, `js_render`, `only_main_content`, `geolocation` | the page: `url`, `final_url`, `status`, `content` (Markdown) |
| `PlineBatchScrape` | `pline_batch_scrape` | `urls` (1-100), `js_render`, `only_main_content` | one page per fetched URL |
| `PlineCrawl` | `pline_crawl` | `url`, `limit` (1-100, default 10), `include_paths`, `exclude_paths` | one page per crawled URL, with `title` |
| `PlineMap` | `pline_map` | `url`, `limit` (1-5000, default 100) | `url`, `title`, `description`, `type` per page |
| `PlineSearch` | `pline_search` | `query`, `num_results` (default 5), `country`, `language`, `tbs` | `url`, `title`, `snippet`, `domain`, `position` per result |

```python
from langchain.agents import create_agent
from langchain_pline import PlineCrawl, PlineMap, PlineScrape, PlineSearch

agent = create_agent(
    "anthropic:claude-sonnet-5-5",
    tools=[PlineSearch(), PlineScrape(), PlineMap(), PlineCrawl()],
)
agent.invoke(
    {"messages": [{"role": "user", "content": "What does pline.ai charge per page?"}]}
)
```

Every tool takes `api_key`, `base_url`, `params` (endpoint options applied to every call, e.g.
`PlineScrape(params={"proxy_strategy": "basic"})`) and `max_chars` (page content per page, 60,000 by
default like the pline.ai MCP server; cut pages carry `truncated: true` and `total_chars`). Crawl and
batch tools also take `poll_interval` and `wait_timeout`. Search uses pline.ai's `fast` mode (1
credit) unless `params` says otherwise.

pline.ai errors (bad key, rate limit, failed job) are returned to the agent as the tool result
instead of stopping the run; set `handle_tool_error=False` to raise them.

## Errors

- `PlineAPIError`: the API returned an error status (`status_code`, `detail`, `request_id`), for
  example `403 API_KEY_NOT_AUTHORIZED` or `429` once retries are used up.
- `PlineJobError`: a crawl / batch job failed, was cancelled or exceeded `wait_timeout` (the job
  keeps running server-side; `error.job["id"]` lets you fetch it later).
- `PlineError`: base class; also raised when a scraped target page itself returned 4xx/5xx.

In `batch_scrape` and `crawl` modes, pages whose target returned 4xx/5xx (or that pline.ai could not
fetch) are skipped with a logged warning instead of failing the whole load. 429 and 503 responses
are retried twice with backoff before an error is raised.

## Using the client directly

```python
from langchain_pline import PlineClient

with PlineClient() as client:
    started = client.start_crawl("https://example.com", limit=100)
    status = client.get_job("crawl", started["id"])
    client.cancel_job("crawl", started["id"])
```

## Development

```bash
uv sync
uv run pytest                                     # unit tests, HTTP mocked
PLINE_API_KEY=... uv run pytest -m integration    # live tests, LangChain standard tool tests
uv run ruff check . && uv run ruff format --check .
uv run mypy langchain_pline
python3 ../../scripts/check_client_sync.py # client.py must match the LlamaIndex package's
```

`langchain_pline/client.py` is shared with `llamaindex/python` as a copy (only `USER_AGENT` differs);
change both together.

## Publishing

```bash
uv build
uv publish --token "$PYPI_TOKEN"
```

Bump `version` in `pyproject.toml` before each release.

## License

[MIT](https://github.com/grepsr/pline-integrations/blob/main/langchain/python/LICENSE)
