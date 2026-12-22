# pline.ai integrations

Framework integrations for the [pline.ai](https://pline.ai) web data API (scrape, batch scrape,
crawl, map and search). API reference: [apidocs.pline.ai](https://apidocs.pline.ai/).

| Framework | Language | Package | Folder | Status |
|---|---|---|---|---|
| LlamaIndex | Python | `llama-index-readers-pline` (PyPI) | [`llamaindex/python`](llamaindex/python) | [Published](https://pypi.org/project/llama-index-readers-pline/) |
| LlamaIndex | TypeScript | `llamaindex-readers-pline` (npm) | [`llamaindex/typescript`](llamaindex/typescript) | Implemented, not yet published |
| LangChain | Python | `langchain-pline` (PyPI): document loader + agent tools | [`langchain/python`](langchain/python) | Implemented, not yet published |
| LangChain | TypeScript | `langchain-pline` (npm): document loader + agent tools | [`langchain/typescript`](langchain/typescript) | Implemented, not yet published |

## Layout

Each integration lives in `<framework>/<language>/` and is a self-contained package with its own
README, tests, version and release. Packages for the same framework should keep the same
behaviour, option names and defaults across languages.

All packages authenticate with a pline.ai API key from the `PLINE_API_KEY` environment variable
(overridable in code) and default to `https://apix.pline.ai/v1` (`PLINE_BASE_URL`). Each package
sends its own `User-Agent` (`llama-index-readers-pline`, `llamaindex-readers-pline-ts`,
`langchain-pline`, `langchain-pline-ts`) so their traffic can be told apart in pline.ai logs.

Documents look the same in every package: the same ids (the page URL; `pline-map:<url>` and
`pline-search:<url>` for map and search results), text and metadata keys. The one difference is
LangChain's `source` metadata, which holds the page URL as LangChain expects, where the LlamaIndex
packages use `"pline"`.

Each package ships its own copy of the HTTP client for its language (`client.py` in Python,
`src/client.ts` in TypeScript; only `USER_AGENT` differs) so no package depends on another
framework's package. Keep each language's copies identical:

```bash
python3 scripts/check_client_sync.py
```

## Releasing

`llama-index-readers-pline` is published to PyPI by GitHub Actions
([`publish-llamaindex-python.yml`](.github/workflows/publish-llamaindex-python.yml)) through
PyPI trusted publishing, so no token is stored anywhere. To release, bump `version` in
`llamaindex/python/pyproject.toml`, commit, then push a matching tag:

```bash
git tag llamaindex-python-v0.1.1 && git push origin llamaindex-python-v0.1.1
```

The workflow runs the tests, checks that the tag matches `version`, builds and uploads.
