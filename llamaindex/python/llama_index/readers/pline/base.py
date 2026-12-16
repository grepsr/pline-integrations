"""pline.ai reader for LlamaIndex."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from typing import Any, Literal

from llama_index.core.bridge.pydantic import Field, PrivateAttr
from llama_index.core.readers.base import BasePydanticReader
from llama_index.core.schema import Document

from llama_index.readers.pline.client import PlineClient, PlineError, artifact_urls

logger = logging.getLogger(__name__)

Mode = Literal["scrape", "batch_scrape", "crawl", "map", "search"]

# Preferred order when a response carries several formats.
_TEXT_KEYS = ("markdown", "clean_markdown", "clean_html", "html_body", "html")
_CRAWL_FORMATS = ("markdown", "clean_html", "html", "links")
# Per-request fields: they differ on every call for the same page, so they are only
# added with include_request_metadata=True (they would otherwise change Document.hash).
_VOLATILE_METADATA = (
    "request_id",
    "session_id",
    "credits_used",
    "job_id",
    "site_tier",
    "proxy_tier",
    "file",
    "screenshot",
)
# Operational fields that should not be embedded or shown to the LLM.
_HIDDEN_METADATA = [*_VOLATILE_METADATA, "status"]
# Modes whose Documents hold a page's content; their doc_id is the bare URL.
_PAGE_MODES = ("scrape", "batch_scrape", "crawl")


class PlineReader(BasePydanticReader):
    """Load web pages as Documents with `pline.ai <https://pline.ai>`_.

    Args:
        api_key: pline.ai API key. Defaults to the ``PLINE_API_KEY`` env var.
        base_url: API base URL. Defaults to ``PLINE_BASE_URL`` or the public API.
        mode: What to run:
            ``"scrape"`` (one page, or each of ``urls`` in turn),
            ``"batch_scrape"`` (a list of known URLs as one background job),
            ``"crawl"`` (follow links from ``url``),
            ``"map"`` (list a site's URLs; one Document per URL),
            ``"search"`` (web search; one Document per organic result).
        params: Options forwarded to the endpoint as-is, in the API's own casing:
            snake_case for scrape / batch_scrape / search (``output``, ``js_render``,
            ``proxy_strategy``, ``num_results``), camelCase for crawl / map
            (``limit``, ``includePaths``, ``scrape``). See the pline.ai API reference.
        poll_interval: Seconds between status checks for crawl / batch_scrape jobs.
        wait_timeout: Max seconds to wait for a crawl / batch_scrape job (None = forever).
        include_request_metadata: Also put per-request fields (``request_id``,
            ``session_id``, ``credits_used``, ``job_id``, tiers, screenshot URLs) in
            Document metadata. Off by default: they change on every call, which changes
            ``Document.hash`` and defeats IngestionPipeline dedup / caching.
        client: Optional pre-built ``PlineClient`` (overrides api_key / base_url).

    Documents use the page URL as ``doc_id`` (map / search results use
    ``pline-map:<url>`` / ``pline-search:<url>``), so re-ingesting a page upserts it.

    Examples:
        .. code-block:: python

            from llama_index.readers.pline import PlineReader

            reader = PlineReader(mode="scrape", params={"output": ["markdown"]})
            docs = reader.load_data("https://example.com")  # same as url=...

    """

    api_key: str | None = Field(default=None, exclude=True, repr=False)
    base_url: str | None = None
    mode: Mode = "scrape"
    params: dict[str, Any] = Field(default_factory=dict)
    poll_interval: float = 5.0
    wait_timeout: float | None = 3600.0
    include_request_metadata: bool = False
    is_remote: bool = True

    _client: PlineClient = PrivateAttr()

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        mode: Mode = "scrape",
        params: dict[str, Any] | None = None,
        poll_interval: float = 5.0,
        wait_timeout: float | None = 3600.0,
        include_request_metadata: bool = False,
        client: PlineClient | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(
            api_key=api_key,
            base_url=base_url,
            mode=mode,
            params=params or {},
            poll_interval=poll_interval,
            wait_timeout=wait_timeout,
            include_request_metadata=include_request_metadata,
            **kwargs,
        )
        self._client = client or PlineClient(api_key=api_key, base_url=base_url)

    @classmethod
    def class_name(cls) -> str:
        return "PlineReader"

    @property
    def client(self) -> PlineClient:
        """The underlying API client, for calls the reader does not wrap."""
        return self._client

    def lazy_load_data(
        self,
        source: str | None = None,
        /,
        *,
        url: str | None = None,
        query: str | None = None,
        urls: list[str] | None = None,
    ) -> Iterator[Document]:
        """Load Documents from pline.ai.

        Pass exactly one of:
            source: positional shorthand for the mode's main input: the URL in scrape,
                batch_scrape, crawl and map mode, the query in search mode.
            url: page (scrape), seed URL (crawl) or site (map).
            query: search query (search mode).
            urls: URLs to scrape (scrape or batch_scrape mode).
        """
        if source is not None:
            if any(x is not None for x in (url, query, urls)):
                raise ValueError("Exactly one of url, query, or urls must be provided.")
            if self.mode == "search":
                query = source
            else:
                url = source

        if sum(x is not None for x in (url, query, urls)) != 1:
            raise ValueError("Exactly one of url, query, or urls must be provided.")

        if self.mode == "search":
            if query is None:
                raise ValueError("search mode requires query.")
            yield from self._search(query)
            return
        if query is not None:
            raise ValueError(f"{self.mode} mode takes url or urls, not query.")

        if self.mode == "scrape":
            for target in urls if urls is not None else [url]:
                yield self._scrape(str(target))
        elif self.mode == "batch_scrape":
            yield from self._batch_scrape(urls if urls is not None else [str(url)])
        elif self.mode in ("crawl", "map"):
            if url is None:
                raise ValueError(f"{self.mode} mode requires url.")
            yield from self._crawl(url) if self.mode == "crawl" else self._map(url)
        else:  # pragma: no cover - guarded by pydantic
            raise ValueError(f"Unknown mode {self.mode!r}.")

    # ------------------------------------------------------------------ modes
    def _scrape(self, url: str) -> Document:
        params = {"output": ["markdown"], **self.params}
        response = self._client.scrape(url, **params)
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
        metadata = {
            "url": url,
            "final_url": response.get("final_url"),
            "status": target_status,
            "request_id": response.get("request_id"),
            "session_id": response.get("session_id"),
            "site_tier": response.get("site_tier"),
            "proxy_tier": response.get("proxy_tier"),
            "credits_used": (response.get("meta_data") or {}).get("credits_used"),
            "partial": response.get("partial"),
            "screenshot": data.get("screenshot") or data.get("screenshot_full_page"),
        }
        return self._document(_text_from(data), "scrape", metadata)

    def _batch_scrape(self, urls: list[str]) -> Iterator[Document]:
        params = {"output": ["markdown"], **self.params}
        job = self._client.batch_scrape(
            urls,
            poll_interval=self.poll_interval,
            wait_timeout=self.wait_timeout,
            **params,
        )
        for row in self._client.batch_results(job):
            # A target 404 comes back as success=true with status=404; skip those too.
            if not row.get("success") or _is_error_status(row.get("status")):
                logger.warning(
                    "pline.ai batch item skipped for %s: status=%s error=%s",
                    row.get("url"),
                    row.get("status"),
                    row.get("error"),
                )
                continue
            metadata = {
                "url": row.get("url"),
                "final_url": row.get("finalUrl"),
                "status": row.get("status"),
                "job_id": job.get("id"),
            }
            yield self._document(_text_from(row), "batch_scrape", metadata)

    def _crawl(self, url: str) -> Iterator[Document]:
        job = self._client.crawl(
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
        for page in self._client.crawl_results(job, fmt):
            # Manifest entry: {"file", "url", "sequence", "metadata": {"title",
            # "statusCode", "language", "description", "sourceUrl", "url"}}
            entry = page["metadata"]
            page_meta = entry.get("metadata") or {}
            status = page_meta.get("statusCode")
            if _is_error_status(status):
                logger.warning(
                    "pline.ai crawl page skipped: %s status=%s", page["url"], status
                )
                continue
            metadata = {
                "url": page["url"],
                "title": page_meta.get("title"),
                "description": page_meta.get("description"),
                "language": page_meta.get("language"),
                "status": status,
                "file": page["file"],
                "job_id": job.get("id"),
            }
            yield self._document(page["content"], "crawl", metadata)

    def _map(self, url: str) -> Iterator[Document]:
        response = self._client.map(url, **self.params)
        for link in response.get("links") or []:
            if isinstance(link, str):
                link = {"url": link}
            text = "\n".join(
                str(link[k]) for k in ("title", "description", "url") if link.get(k)
            )
            metadata = {
                "url": link.get("url"),
                "title": link.get("title"),
                "description": link.get("description"),
                "type": link.get("type"),
            }
            yield self._document(text, "map", metadata)

    def _search(self, query: str) -> Iterator[Document]:
        response = self._client.search(query, **self.params)
        for result in response.get("organic") or []:
            text = _text_from(result) or "\n\n".join(
                str(result[k]) for k in ("title", "snippet") if result.get(k)
            )
            metadata = {
                "url": result.get("link"),
                "title": result.get("title"),
                "snippet": result.get("snippet"),
                "domain": result.get("domain"),
                "position": result.get("position"),
                "query": query,
            }
            yield self._document(text, "search", metadata)

    # ------------------------------------------------------------------ helpers
    def _document(self, text: str, mode: str, metadata: dict[str, Any]) -> Document:
        clean = {
            k: v
            for k, v in metadata.items()
            if v is not None
            and (self.include_request_metadata or k not in _VOLATILE_METADATA)
        }
        clean = {"source": "pline", "mode": mode, **clean}
        hidden = [k for k in _HIDDEN_METADATA if k in clean]
        url = clean.get("url")
        kwargs: dict[str, Any] = {}
        if url:
            # stable id so IngestionPipeline / docstores upsert instead of duplicate
            kwargs["id_"] = url if mode in _PAGE_MODES else f"pline-{mode}:{url}"
        return Document(
            text=text or "",
            metadata=clean,
            excluded_embed_metadata_keys=hidden,
            excluded_llm_metadata_keys=hidden,
            **kwargs,
        )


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
