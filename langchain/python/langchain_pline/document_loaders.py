"""pline.ai document loader for LangChain. Mirrors the LlamaIndex packages' PlineReader."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from typing import Any, Literal

from langchain_core.document_loaders import BaseLoader
from langchain_core.documents import Document

from langchain_pline.client import PlineClient, PlineError, artifact_urls

logger = logging.getLogger(__name__)

Mode = Literal["scrape", "batch_scrape", "crawl", "map", "search"]
MODES: tuple[str, ...] = ("scrape", "batch_scrape", "crawl", "map", "search")

# Preferred order when a response carries several formats.
_TEXT_KEYS = ("markdown", "clean_markdown", "clean_html", "html_body", "html")
_CRAWL_FORMATS = ("markdown", "clean_html", "html", "links")
# Per-request fields: they differ on every call for the same page, so they are only
# added with include_request_metadata=True. LangChain's indexing API hashes metadata,
# so keeping them would make every page look changed on every run.
_VOLATILE_METADATA = frozenset(
    {
        "request_id",
        "session_id",
        "credits_used",
        "job_id",
        "site_tier",
        "proxy_tier",
        "file",
        "screenshot",
    }
)
# Modes whose Documents hold a page's content; their id is the bare URL.
_PAGE_MODES = ("scrape", "batch_scrape", "crawl")


class PlineLoader(BaseLoader):
    """Load web pages as LangChain Documents with `pline.ai <https://pline.ai>`_.

    Setup:
        .. code-block:: bash

            pip install -U langchain-pline
            export PLINE_API_KEY="your-api-key"

    Instantiate:
        .. code-block:: python

            from langchain_pline import PlineLoader

            loader = PlineLoader("https://example.com")  # same as url="https://example.com"
            docs = loader.load()

    Args:
        source: Positional shorthand for the mode's main input: the URL in scrape,
            batch_scrape, crawl and map mode, the query in search mode.
        url: Page (scrape, batch_scrape), seed URL (crawl) or site (map).
        urls: URLs to scrape (scrape or batch_scrape mode).
        query: Search query (search mode).
        mode: ``"scrape"`` (default; one page, or each of ``urls`` in turn),
            ``"batch_scrape"`` (known URLs as one background job), ``"crawl"`` (follow
            links), ``"map"`` (one Document per discovered URL) or ``"search"`` (one
            Document per organic result).
        params: Options forwarded to the endpoint as-is, in the API's own casing:
            snake_case for scrape / batch_scrape / search (``output``, ``js_render``,
            ``proxy_strategy``, ``num_results``), camelCase for crawl / map (``limit``,
            ``includePaths``, ``scrape``). See https://apidocs.pline.ai/.
        api_key: pline.ai API key. Defaults to the ``PLINE_API_KEY`` env var.
        base_url: API base URL. Defaults to ``PLINE_BASE_URL`` or the public API.
        poll_interval: Seconds between status checks for crawl / batch_scrape jobs.
        wait_timeout: Max seconds to wait for a crawl / batch_scrape job (None = forever).
        include_request_metadata: Also keep per-request fields (``request_id``,
            ``session_id``, ``credits_used``, ``job_id``, tiers, screenshot URLs) in
            metadata. Off by default: they change on every call, which defeats the
            indexing API's change detection.
        client: Optional pre-built ``PlineClient`` (overrides api_key / base_url).

    Documents carry ``source`` (the page URL, LangChain's convention), ``url``, ``mode``
    and the endpoint's stable fields. Page documents use the URL as ``id``; map and
    search results use ``pline-map:<url>`` and ``pline-search:<url>``.
    """

    def __init__(
        self,
        source: str | None = None,
        /,
        *,
        url: str | None = None,
        urls: list[str] | None = None,
        query: str | None = None,
        mode: Mode = "scrape",
        params: dict[str, Any] | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
        poll_interval: float = 5.0,
        wait_timeout: float | None = 3600.0,
        include_request_metadata: bool = False,
        client: PlineClient | None = None,
    ) -> None:
        if mode not in MODES:
            raise ValueError(f"Unknown mode {mode!r}; use one of {', '.join(MODES)}.")
        if source is not None:
            if any(x is not None for x in (url, query, urls)):
                raise ValueError("Exactly one of url, query, or urls must be provided.")
            if mode == "search":
                query = source
            else:
                url = source
        if sum(x is not None for x in (url, query, urls)) != 1:
            raise ValueError("Exactly one of url, query, or urls must be provided.")
        if mode == "search" and query is None:
            raise ValueError("search mode requires query.")
        if mode != "search" and query is not None:
            raise ValueError(f"{mode} mode takes url or urls, not query.")
        if mode in ("crawl", "map") and url is None:
            raise ValueError(f"{mode} mode requires url.")

        self.url = url
        self.urls = list(urls) if urls is not None else None
        self.query = query
        self.mode: Mode = mode
        self.params: dict[str, Any] = dict(params or {})
        self.poll_interval = poll_interval
        self.wait_timeout = wait_timeout
        self.include_request_metadata = include_request_metadata
        self.client = client or PlineClient(api_key=api_key, base_url=base_url)

    def lazy_load(self) -> Iterator[Document]:
        """Yield Documents one at a time."""
        if self.mode == "search":
            yield from self._search(str(self.query))
        elif self.mode == "scrape":
            for target in self.urls if self.urls is not None else [str(self.url)]:
                yield self._scrape(str(target))
        elif self.mode == "batch_scrape":
            yield from self._batch_scrape(
                self.urls if self.urls is not None else [str(self.url)]
            )
        elif self.mode == "crawl":
            yield from self._crawl(str(self.url))
        else:
            yield from self._map(str(self.url))

    # ------------------------------------------------------------------ modes
    def _scrape(self, url: str) -> Document:
        params = {"output": ["markdown"], **self.params}
        response = self.client.scrape(url, **params)
        target_status = response.get("status")
        if _is_error_status(target_status):
            raise PlineError(
                f"pline.ai could not fetch {url}: target returned {target_status} "
                f"(request_id={response.get('request_id')})"
            )
        data = response.get("data") or {}
        if not any(data.values()):
            logger.warning(
                "pline.ai returned no content for %s; if the page is client-rendered, "
                "retry with params={'js_render': True}",
                url,
            )
        return self._document(
            _text_from(data),
            "scrape",
            {
                "url": url,
                "final_url": response.get("final_url"),
                "status": target_status,
                "request_id": response.get("request_id"),
                "session_id": response.get("session_id"),
                "site_tier": response.get("site_tier"),
                "proxy_tier": response.get("proxy_tier"),
                "credits_used": (response.get("meta_data") or {}).get("credits_used"),
                "partial": response.get("partial"),
                "screenshot": data.get("screenshot")
                or data.get("screenshot_full_page"),
            },
        )

    def _batch_scrape(self, urls: list[str]) -> Iterator[Document]:
        params = {"output": ["markdown"], **self.params}
        job = self.client.batch_scrape(
            urls,
            poll_interval=self.poll_interval,
            wait_timeout=self.wait_timeout,
            **params,
        )
        for row in self.client.batch_results(job):
            # A target 404 comes back as success=true with status=404; skip those too.
            if not row.get("success") or _is_error_status(row.get("status")):
                logger.warning(
                    "pline.ai batch item skipped for %s: status=%s error=%s",
                    row.get("url"),
                    row.get("status"),
                    row.get("error"),
                )
                continue
            yield self._document(
                _text_from(row),
                "batch_scrape",
                {
                    "url": row.get("url"),
                    "final_url": row.get("finalUrl"),
                    "status": row.get("status"),
                    "job_id": job.get("id"),
                },
            )

    def _crawl(self, url: str) -> Iterator[Document]:
        job = self.client.crawl(
            url,
            poll_interval=self.poll_interval,
            wait_timeout=self.wait_timeout,
            **self.params,
        )
        available = artifact_urls(job)
        fmt = next((f for f in _CRAWL_FORMATS if f in available), None)
        if fmt is None:
            raise PlineError(
                f"crawl job {job.get('id')} produced no text artifact; got {sorted(available)}"
            )
        for page in self.client.crawl_results(job, fmt):
            # Manifest entry: {"file", "url", "sequence", "metadata": {"title",
            # "statusCode", "language", "description", "sourceUrl", "url"}}
            page_meta = page["metadata"].get("metadata") or {}
            status = page_meta.get("statusCode")
            if _is_error_status(status):
                logger.warning(
                    "pline.ai crawl page skipped: %s status=%s", page["url"], status
                )
                continue
            yield self._document(
                page["content"],
                "crawl",
                {
                    "url": page["url"],
                    "title": page_meta.get("title"),
                    "description": page_meta.get("description"),
                    "language": page_meta.get("language"),
                    "status": status,
                    "file": page["file"],
                    "job_id": job.get("id"),
                },
            )

    def _map(self, url: str) -> Iterator[Document]:
        response = self.client.map(url, **self.params)
        for link in response.get("links") or []:
            if isinstance(link, str):
                link = {"url": link}
            text = "\n".join(
                str(link[k]) for k in ("title", "description", "url") if link.get(k)
            )
            yield self._document(
                text,
                "map",
                {
                    "url": link.get("url"),
                    "title": link.get("title"),
                    "description": link.get("description"),
                    "type": link.get("type"),
                },
            )

    def _search(self, query: str) -> Iterator[Document]:
        response = self.client.search(query, **self.params)
        for result in response.get("organic") or []:
            text = _text_from(result) or "\n\n".join(
                str(result[k]) for k in ("title", "snippet") if result.get(k)
            )
            yield self._document(
                text,
                "search",
                {
                    "url": result.get("link"),
                    "title": result.get("title"),
                    "snippet": result.get("snippet"),
                    "domain": result.get("domain"),
                    "position": result.get("position"),
                    "query": query,
                },
            )

    # ---------------------------------------------------------------- helpers
    def _document(self, text: str, mode: str, metadata: dict[str, Any]) -> Document:
        clean = {
            k: v
            for k, v in metadata.items()
            if v is not None
            and (self.include_request_metadata or k not in _VOLATILE_METADATA)
        }
        url = clean.get("url")
        # LangChain convention: `source` is the document's origin (here, the page URL).
        clean = (
            {"source": url, "mode": mode, **clean} if url else {"mode": mode, **clean}
        )
        doc_id = None
        if (
            url
        ):  # stable id so vector stores / the indexing API upsert instead of duplicate
            doc_id = url if mode in _PAGE_MODES else f"pline-{mode}:{url}"
        return Document(id=doc_id, page_content=text or "", metadata=clean)


def _is_error_status(status: Any) -> bool:
    return isinstance(status, int) and status >= 400


def _text_from(data: dict[str, Any]) -> str:
    for key in _TEXT_KEYS:
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value
    links = data.get("links")
    if isinstance(links, list) and links:
        return "\n".join(str(link) for link in links)
    return ""
