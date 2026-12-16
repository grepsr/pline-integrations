# pline.ai integrations

Framework integrations for the [pline.ai](https://pline.ai) web data API (scrape, batch scrape,
crawl, map and search). API reference: [apidocs.pline.ai](https://apidocs.pline.ai/).

| Framework | Language | Package | Folder | Status |
|---|---|---|---|---|
| LlamaIndex | Python | `llama-index-readers-pline` (PyPI) | [`llamaindex/python`](llamaindex/python) | Implemented, not yet published |
| LlamaIndex | TypeScript | `llamaindex-readers-pline` (npm) | [`llamaindex/typescript`](llamaindex/typescript) | Implemented, not yet published |
| LangChain | Python | — | `langchain/python` | Planned |

## Layout

Each integration lives in `<framework>/<language>/` and is a self-contained package with its own
README, tests, version and release. Packages for the same framework should keep the same
behaviour, option names and defaults across languages.

All packages authenticate with a pline.ai API key from the `PLINE_API_KEY` environment variable
(overridable in code) and default to `https://apix.pline.ai/v1` (`PLINE_BASE_URL`). Each package
sends its own `User-Agent` (`llama-index-readers-pline` for Python, `llamaindex-readers-pline-ts`
for TypeScript) so their traffic can be told apart in pline.ai logs.
