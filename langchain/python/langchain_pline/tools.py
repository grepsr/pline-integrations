"""pline.ai tools for LangChain agents.

Each tool runs through PlineLoader, so defaults (Markdown output), skip rules and errors
match the loader. Results are JSON-friendly dicts; page content is capped at
``max_chars`` per page (60,000 by default, like the pline.ai MCP server) and flagged
with ``truncated`` when cut.
"""

from __future__ import annotations

import os
from typing import Any, Literal

from langchain_core.callbacks import CallbackManagerForToolRun
from langchain_core.documents import Document
from langchain_core.tools import BaseTool, ToolException
from pydantic import BaseModel, Field, SecretStr, model_validator

from langchain_pline.client import PlineClient, PlineError
from langchain_pline.document_loaders import PlineLoader

_JS_RENDER = (
    "Leave unset to let pline.ai decide. true forces a browser (for client-rendered "
    "pages); false forbids one (cheapest, fails instead of escalating)."
)


class _PlineBaseTool(BaseTool):
    """Shared configuration for pline.ai tools."""

    api_key: SecretStr | None = None
    """pline.ai API key. Defaults to the PLINE_API_KEY environment variable."""
    base_url: str | None = None
    """API base URL. Defaults to PLINE_BASE_URL or https://apix.pline.ai/v1."""
    params: dict[str, Any] = Field(default_factory=dict)
    """Extra endpoint options applied to every call (e.g. {"proxy_strategy": "basic"})."""
    max_chars: int = 60_000
    """Maximum characters of page content returned per page."""
    client: Any = Field(default=None, exclude=True)
    """Pre-built PlineClient (overrides api_key / base_url)."""
    handle_tool_error: bool = True
    """Return pline.ai errors to the agent as text instead of raising."""

    @model_validator(mode="before")
    @classmethod
    def _resolve_api_key(cls, values: Any) -> Any:
        if (
            isinstance(values, dict)
            and not values.get("api_key")
            and not values.get("client")
        ):
            env_key = os.environ.get("PLINE_API_KEY", "").strip()
            if env_key:
                values = {**values, "api_key": env_key}
        return values

    @model_validator(mode="after")
    def _build_client(self) -> _PlineBaseTool:
        if self.client is None:
            key = self.api_key.get_secret_value() if self.api_key else None
            self.client = PlineClient(api_key=key, base_url=self.base_url)
        return self

    def _load(self, *args: Any, **kwargs: Any) -> list[Document]:
        try:
            return PlineLoader(*args, client=self.client, **kwargs).load()
        except (PlineError, ValueError) as error:
            raise ToolException(str(error)) from error

    def _pages(self, docs: list[Document]) -> list[dict[str, Any]]:
        return [self._page(doc) for doc in docs]

    def _page(self, doc: Document) -> dict[str, Any]:
        meta = {k: v for k, v in doc.metadata.items() if k not in ("source", "mode")}
        text = doc.page_content
        page: dict[str, Any] = {**meta, "content": text[: self.max_chars]}
        if len(text) > self.max_chars:
            page.update(truncated=True, total_chars=len(text))
        return page


def _options(**values: Any) -> dict[str, Any]:
    return {k: v for k, v in values.items() if v is not None}


# --------------------------------------------------------------------- scrape
class PlineScrapeInput(BaseModel):
    url: str = Field(description="Absolute http(s) URL of the page to fetch.")
    js_render: bool | None = Field(default=None, description=_JS_RENDER)
    only_main_content: bool | None = Field(
        default=None,
        description="Strip navigation, footers and ads (pline.ai default: true).",
    )
    geolocation: str | None = Field(
        default=None,
        description="Fetch as a visitor from this 2-letter country code, e.g. 'US'.",
    )


class PlineScrape(_PlineBaseTool):
    """Fetch one web page as Markdown with pline.ai.

    Setup:
        ``pip install -U langchain-pline`` and set ``PLINE_API_KEY``.

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineScrape

            tool = PlineScrape()
            tool.invoke({"url": "https://example.com"})
    """

    name: str = "pline_scrape"
    description: str = (
        "Fetch a single web page and return its content as clean Markdown, with its "
        "final URL and HTTP status. Handles blocked and JavaScript-heavy pages. "
        "Input: the page URL."
    )
    args_schema: type[BaseModel] = PlineScrapeInput

    def _run(
        self,
        url: str,
        js_render: bool | None = None,
        only_main_content: bool | None = None,
        geolocation: str | None = None,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> dict[str, Any]:
        params = {
            **self.params,
            **_options(
                js_render=js_render,
                only_main_content=only_main_content,
                geolocation=geolocation,
            ),
        }
        return self._page(self._load(url=url, params=params)[0])


# --------------------------------------------------------------- batch scrape
class PlineBatchScrapeInput(BaseModel):
    urls: list[str] = Field(
        min_length=1,
        max_length=100,
        description="Absolute http(s) URLs to fetch (1-100).",
    )
    js_render: bool | None = Field(default=None, description=_JS_RENDER)
    only_main_content: bool | None = Field(
        default=None,
        description="Strip navigation, footers and ads (pline.ai default: true).",
    )


class PlineBatchScrape(_PlineBaseTool):
    """Fetch a list of known web pages as Markdown in one pline.ai job.

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineBatchScrape

            tool = PlineBatchScrape()
            tool.invoke({"urls": ["https://example.com/a", "https://example.com/b"]})
    """

    name: str = "pline_batch_scrape"
    description: str = (
        "Fetch several known web pages at once and return each one's content as "
        "Markdown. Pages that cannot be fetched (e.g. 404) are left out. "
        "Input: a list of page URLs."
    )
    args_schema: type[BaseModel] = PlineBatchScrapeInput
    poll_interval: float = 5.0
    """Seconds between job status checks."""
    wait_timeout: float | None = 600.0
    """Max seconds to wait for the job."""

    def _run(
        self,
        urls: list[str],
        js_render: bool | None = None,
        only_main_content: bool | None = None,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> list[dict[str, Any]]:
        params = {
            **self.params,
            **_options(js_render=js_render, only_main_content=only_main_content),
        }
        return self._pages(
            self._load(
                urls=urls,
                mode="batch_scrape",
                params=params,
                poll_interval=self.poll_interval,
                wait_timeout=self.wait_timeout,
            )
        )


# ---------------------------------------------------------------------- crawl
class PlineCrawlInput(BaseModel):
    url: str = Field(description="Absolute http(s) URL to start crawling from.")
    limit: int = Field(
        default=10, ge=1, le=100, description="Maximum pages to fetch (1-100)."
    )
    include_paths: list[str] | None = Field(
        default=None, description="Regexes; only URL paths matching one are crawled."
    )
    exclude_paths: list[str] | None = Field(
        default=None, description="Regexes; URL paths matching one are skipped."
    )


class PlineCrawl(_PlineBaseTool):
    """Crawl a site from a starting URL and return each page as Markdown.

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineCrawl

            tool = PlineCrawl()
            tool.invoke({"url": "https://example.com/docs", "limit": 5})
    """

    name: str = "pline_crawl"
    description: str = (
        "Crawl a website by following links from a starting URL and return each "
        "page's content as Markdown with its URL and title. Use pline_map first to "
        "see which URLs exist, and keep 'limit' small. Input: the start URL."
    )
    args_schema: type[BaseModel] = PlineCrawlInput
    poll_interval: float = 5.0
    """Seconds between job status checks."""
    wait_timeout: float | None = 900.0
    """Max seconds to wait for the job."""

    def _run(
        self,
        url: str,
        limit: int = 10,
        include_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> list[dict[str, Any]]:
        params = {
            **self.params,
            "limit": limit,
            **_options(includePaths=include_paths, excludePaths=exclude_paths),
        }
        return self._pages(
            self._load(
                url=url,
                mode="crawl",
                params=params,
                poll_interval=self.poll_interval,
                wait_timeout=self.wait_timeout,
            )
        )


# ------------------------------------------------------------------------ map
class PlineMapInput(BaseModel):
    url: str = Field(description="Site or section URL to list pages for.")
    limit: int = Field(
        default=100, ge=1, le=5000, description="Maximum URLs to return (1-5000)."
    )


class PlineMap(_PlineBaseTool):
    """List a site's URLs (with titles and descriptions) without fetching the pages.

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineMap

            tool = PlineMap()
            tool.invoke({"url": "https://example.com", "limit": 50})
    """

    name: str = "pline_map"
    description: str = (
        "List the pages of a website (URL, title, description, page type) from its "
        "sitemaps or search, without fetching them. Cheap way to find the right page "
        "before scraping or crawling. Input: the site URL."
    )
    args_schema: type[BaseModel] = PlineMapInput

    def _run(
        self,
        url: str,
        limit: int = 100,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> list[dict[str, Any]]:
        docs = self._load(url=url, mode="map", params={**self.params, "limit": limit})
        return [
            {k: v for k, v in doc.metadata.items() if k not in ("source", "mode")}
            for doc in docs
        ]


# --------------------------------------------------------------------- search
class PlineSearchInput(BaseModel):
    query: str = Field(description="The web search query.")
    num_results: int = Field(
        default=5, ge=1, le=100, description="Number of results to return (1-100)."
    )
    country: str | None = Field(
        default=None, description="2-letter country code to search from, e.g. 'US'."
    )
    language: str | None = Field(
        default=None, description="2-letter language code, e.g. 'en'."
    )
    tbs: Literal["qdr:d", "qdr:w", "qdr:m"] | None = Field(
        default=None, description="Recency filter: past day, week or month."
    )


class PlineSearch(_PlineBaseTool):
    """Search the web with pline.ai and return the organic results.

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineSearch

            tool = PlineSearch()
            tool.invoke({"query": "best vector databases", "num_results": 5})
    """

    name: str = "pline_search"
    description: str = (
        "Search the web and return the top organic results (URL, title, snippet, "
        "position). Use pline_scrape on a result URL to read the full page. "
        "Input: a search query."
    )
    args_schema: type[BaseModel] = PlineSearchInput

    def _run(
        self,
        query: str,
        num_results: int = 5,
        country: str | None = None,
        language: str | None = None,
        tbs: str | None = None,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> list[dict[str, Any]]:
        params = {
            "mode": "fast",
            **self.params,
            "num_results": num_results,
            **_options(country=country, language=language, tbs=tbs),
        }
        docs = self._load(query=query, mode="search", params=params)
        return [
            {
                k: v
                for k, v in doc.metadata.items()
                if k not in ("source", "mode", "query")
            }
            for doc in docs
        ]
