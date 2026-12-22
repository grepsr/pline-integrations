# LlamaIndex Readers Integration: pline.ai

Load web pages into LlamaIndex `Document`s with [pline.ai](https://pline.ai). Blocked pages,
JavaScript rendering, retries and proxy escalation are handled by pline.ai server-side.

```bash
pip install llama-index-readers-pline
```

Get an API key from pline.ai and either pass it as `api_key=` or set it in the environment:

```bash
export PLINE_API_KEY=your-api-key
# optional, defaults to https://apix.pline.ai/v1
export PLINE_BASE_URL=https://apix.pline.ai/v1
```

## Usage

`PlineReader` supports the same five operations as the pline.ai MCP server. Pick one with `mode`
and pass exactly one of `url`, `urls` or `query` to `load_data`, or a single value without a
keyword: it is the URL in every mode except `search`, where it is the query.

| `mode` | Input | Endpoint | Documents |
|---|---|---|---|
| `scrape` (default) | `url` or `urls` | `POST /scrape` | one per page |
| `batch_scrape` | `urls` | `POST /batch/scrape` (background job) | one per successful URL |
| `crawl` | `url` | `POST /crawl` (background job) | one per crawled page |
| `map` | `url` | `POST /map` | one per discovered URL |
| `search` | `query` | `GET /serp` | one per organic result |

```python
from llama_index.readers.pline import PlineReader

# One page as Markdown (the default output for scrape / batch_scrape)
docs = PlineReader().load_data("https://example.com/pricing")
# ...the same as load_data(url="https://example.com/pricing")

# A JavaScript-heavy page, fetched from the US
reader = PlineReader(params={"js_render": True, "geolocation": "US"})
docs = reader.load_data(url="https://example.com/app")

# Many known URLs as one background job
reader = PlineReader(mode="batch_scrape")
docs = reader.load_data(urls=["https://example.com/a", "https://example.com/b"])

# Follow links from a seed URL
reader = PlineReader(
    mode="crawl",
    params={"limit": 50, "includePaths": ["^/blog/"]},
    wait_timeout=1800,
)
docs = reader.load_data(url="https://example.com")

# Discover a site's URLs (use before a crawl to size it)
docs = PlineReader(mode="map", params={"limit": 500}).load_data(
    url="https://example.com"
)

# Web search: in search mode a value without a keyword is the query
docs = PlineReader(mode="search", params={"num_results": 5, "mode": "fast"}).load_data(
    "vector database benchmarks"
)
```

Use it in an index like any other reader:

```python
from llama_index.core import VectorStoreIndex

index = VectorStoreIndex.from_documents(docs)
print(index.as_query_engine().query("What plans are offered?"))
```

### In an ingestion pipeline (RAG)

`PlineReader` plugs into `IngestionPipeline` through `ReaderConfig`. Each page's URL is its
`doc_id` and its metadata holds no per-request values, so re-running the pipeline on unchanged
pages skips them, and changed pages are upserted instead of duplicated:

```python
from llama_index.core.ingestion import IngestionPipeline
from llama_index.core.node_parser import SentenceSplitter
from llama_index.core.readers.base import ReaderConfig
from llama_index.core.storage.docstore import SimpleDocumentStore

pipeline = IngestionPipeline(
    readers=[
        ReaderConfig(
            reader=PlineReader(mode="crawl", params={"limit": 100}),
            reader_kwargs={"url": "https://example.com/docs"},
        )
    ],
    transformations=[SentenceSplitter(chunk_size=512, chunk_overlap=50), embed_model],
    docstore=SimpleDocumentStore(),
    vector_store=vector_store,  # any LlamaIndex vector store
)
nodes = pipeline.run()  # run again later: only new or changed pages are re-embedded
```

See [`examples/rag_pipeline.py`](https://github.com/grepsr/pline-integrations/blob/main/llamaindex/python/examples/rag_pipeline.py) for a complete runnable example.

`aload_data` / `alazy_load_data` work too (LlamaIndex runs the sync reader in a thread).

### Parameters

`params` is sent to the endpoint unchanged, in the casing the API expects. Unknown or mis-cased
fields are rejected by the API with a `422` naming the field.

| Mode | Casing | Common options |
|---|---|---|
| `scrape`, `batch_scrape` | snake_case | `output`, `js_render`, `proxy_strategy`, `only_main_content`, `geolocation`, `session_id`, `actions`, `timeout`, `wait_selector`, `wait_ms` |
| `crawl` | camelCase (nested `scrape` is snake_case) | `limit`, `includePaths`, `excludePaths`, `maxDiscoveryDepth`, `sitemap`, `crawlEntireDomain`, `allowSubdomains`, `output`, `scrape` |
| `map` | camelCase | `limit`, `sitemap`, `includeSubdomains`, `ignoreQueryParameters`, `timeout` |
| `search` | snake_case | `num_results`, `country`, `language`, `tbs`, `device`, `mode`, `output` |

The full list is in the
[pline.ai API reference](https://github.com/grepsr/pline.ai/blob/main/mcp-server/docs/reference.md).
Tips from pline.ai: leave `js_render` and `proxy_strategy` unset so the service decides, prefer
Markdown output for LLM input, and reuse the `session_id` from a previous document's metadata
for repeated requests to the same site.

### Document metadata

Every document has `source="pline"`, `mode` and `url`, plus stable fields from the endpoint
(`final_url`, `status`, `title`, ...). Page documents (scrape, batch_scrape, crawl) use the URL as
`doc_id`; map and search results use `pline-map:<url>` and `pline-search:<url>`.

Per-request fields (`request_id`, `session_id`, `credits_used`, `job_id`, tiers, screenshot URLs)
differ on every call, which would change `Document.hash` and make pipelines re-embed unchanged
pages, so they are left out by default. Pass `include_request_metadata=True` to keep them (for
example to quote `request_id` to pline.ai support); they are still excluded from embeddings and
LLM prompts.

### Errors

- `PlineAPIError`: the API returned an error status (`status_code`, `detail`, `request_id`).
- `PlineJobError`: a crawl / batch job failed, was cancelled or exceeded `wait_timeout`
  (the job keeps running server-side; `error.job["id"]` lets you fetch it later).
- `PlineError`: base class; also raised when a scraped target page itself returned 4xx/5xx.

In `batch_scrape` and `crawl` modes, pages whose target returned 4xx/5xx (or that pline.ai could
not fetch) are skipped with a logged warning instead of failing the whole load.

## Using the client directly

`PlineClient` is a thin wrapper over the HTTP API, useful for job control the reader does not do:

```python
from llama_index.readers.pline import PlineClient

with PlineClient() as client:
    started = client.start_crawl("https://example.com", limit=100)
    status = client.get_job("crawl", started["id"])
    client.cancel_job("crawl", started["id"])
```

## Development

```bash
uv sync
uv run pytest
uv run ruff check . && uv run ruff format --check .
uv run mypy llama_index
```

## Publishing

```bash
uv build                       # dist/*.whl and dist/*.tar.gz
uv publish --token "$PYPI_TOKEN"
```

Bump `version` in `pyproject.toml` before each release.
