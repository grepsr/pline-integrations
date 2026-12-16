# pline.ai integrations

Framework integrations for the [pline.ai](https://pline.ai) web data API (scrape, batch scrape,
crawl, map and search). API reference: [apidocs.pline.ai](https://apidocs.pline.ai/).

| Framework | Language | Package | Folder | Status |
|---|---|---|---|---|
| LlamaIndex | Python | `llama-index-readers-pline` (PyPI) | [`llamaindex/python`](llamaindex/python) | Implemented, not yet published |
| LlamaIndex | TypeScript | `llamaindex-readers-pline` (npm) | [`llamaindex/typescript`](llamaindex/typescript) | Implemented, not yet published |
| LangChain | Python | `langchain-pline` (PyPI): document loader + agent tools | [`langchain/python`](langchain/python) | Implemented, not yet published |

## Layout

Each integration lives in `<framework>/<language>/` and is a self-contained package with its own
README, tests, version and release. Packages for the same framework should keep the same
behaviour, option names and defaults across languages.

All packages authenticate with a pline.ai API key from the `PLINE_API_KEY` environment variable
(overridable in code) and default to `https://apix.pline.ai/v1` (`PLINE_BASE_URL`). Each package
sends its own `User-Agent` (`llama-index-readers-pline`, `llamaindex-readers-pline-ts`,
`langchain-pline`) so their traffic can be told apart in pline.ai logs.

Documents look the same in every package: the same ids (the page URL; `pline-map:<url>` and
`pline-search:<url>` for map and search results), text and metadata keys. The one difference is
LangChain's `source` metadata, which holds the page URL as LangChain expects, where the LlamaIndex
packages use `"pline"`.

The Python packages each ship a copy of the same HTTP client (`client.py`, only `USER_AGENT`
differs) so neither depends on the other framework. Keep the copies identical:

```bash
python3 scripts/check_python_client_sync.py
```
