# pline.ai integrations

[![PyPI: llama-index-readers-pline](https://img.shields.io/pypi/v/llama-index-readers-pline.svg?label=llama-index-readers-pline)](https://pypi.org/project/llama-index-readers-pline/)
[![npm: llamaindex-readers-pline](https://img.shields.io/npm/v/llamaindex-readers-pline.svg?label=llamaindex-readers-pline)](https://www.npmjs.com/package/llamaindex-readers-pline)
[![PyPI: langchain-pline](https://img.shields.io/pypi/v/langchain-pline.svg?label=langchain-pline%20%28PyPI%29)](https://pypi.org/project/langchain-pline/)
[![npm: langchain-pline](https://img.shields.io/npm/v/langchain-pline.svg?label=langchain-pline%20%28npm%29)](https://www.npmjs.com/package/langchain-pline)
[![CI](https://github.com/grepsr/pline-integrations/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/grepsr/pline-integrations/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Framework integrations for the [pline.ai](https://pline.ai) web data API (scrape, batch scrape,
crawl, map and search). API reference: [apidocs.pline.ai](https://apidocs.pline.ai/).

| Framework | Language | Package | Folder | Status |
|---|---|---|---|---|
| LlamaIndex | Python | `llama-index-readers-pline` (PyPI) | [`llamaindex/python`](llamaindex/python) | [Published](https://pypi.org/project/llama-index-readers-pline/) |
| LlamaIndex | TypeScript | `llamaindex-readers-pline` (npm) | [`llamaindex/typescript`](llamaindex/typescript) | [Published](https://www.npmjs.com/package/llamaindex-readers-pline) |
| LangChain | Python | `langchain-pline` (PyPI): document loader + agent tools | [`langchain/python`](langchain/python) | [Published](https://pypi.org/project/langchain-pline/) |
| LangChain | TypeScript | `langchain-pline` (npm): document loader + agent tools | [`langchain/typescript`](langchain/typescript) | [Published](https://www.npmjs.com/package/langchain-pline) |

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

## Development

Each package follows its own language's conventions, enforced in CI
([`ci.yml`](.github/workflows/ci.yml)) on every push and pull request:

| Packages | Format | Lint | Types | Tests | Run everything |
|---|---|---|---|---|---|
| Python | Ruff | Ruff | mypy | pytest (3.11 to 3.14) | see the package README |
| TypeScript | Prettier | ESLint | tsc (strict) | vitest (Node 22, 24) | `npm run check` |

CI also installs each TypeScript package on Node 20, the oldest supported version, and checks
that the HTTP client copies match. The repository's `.editorconfig` and `.pre-commit-config.yaml`
apply the same formatting in your editor and on commit:

```bash
uv tool install pre-commit && pre-commit install
```

## Releasing

Packages are published by GitHub Actions through trusted publishing, so no PyPI or npm token is
stored anywhere. Each workflow checks that the tag matches the package version, runs the checks,
builds and uploads; run it by hand from the Actions tab for a dry run that publishes nothing.

| Package | Workflow | Tag |
|---|---|---|
| `llama-index-readers-pline` (PyPI) | [`publish-llamaindex-python.yml`](.github/workflows/publish-llamaindex-python.yml) | `llamaindex-python-v<version>` |
| `llamaindex-readers-pline` (npm) | [`publish-llamaindex-typescript.yml`](.github/workflows/publish-llamaindex-typescript.yml) | `llamaindex-typescript-v<version>` |

npm only lets a trusted publisher publish a package that already exists, so the first npm version
of a package is published by hand (`npm publish` in its folder) and its trusted publisher is then
set up as described at the top of its workflow. Tag releases work from the second version on.

To release, bump the version (`pyproject.toml` then `uv lock`, or `npm version patch --no-git-tag-version`),
commit and push, then push the matching tag, for example:

```bash
git tag llamaindex-python-v0.1.2 && git push origin llamaindex-python-v0.1.2
```

## License

[MIT](LICENSE)
