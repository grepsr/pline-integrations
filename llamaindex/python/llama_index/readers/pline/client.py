"""Minimal synchronous client for the pline.ai API.

Covers the public surface that the pline.ai exposes:

    POST /scrape                      -> PlineClient.scrape
    POST /batch/scrape (+ GET/DELETE) -> PlineClient.start_batch_scrape / batch_scrape
    POST /crawl (+ GET/DELETE)        -> PlineClient.start_crawl / crawl
    POST /map                         -> PlineClient.map
    GET  /serp                        -> PlineClient.search

Request options are passed through unchanged, using the casing the API expects
(snake_case for /scrape, /batch/scrape and /serp; camelCase for /crawl and /map).
The API rejects unknown fields with a 422 naming the field, so the client does not
duplicate that validation. See https://apidocs.pline.ai/ for the reference.
"""

from __future__ import annotations

import io
import json
import os
import time
import uuid
import zipfile
from collections.abc import Iterator, Mapping, Sequence
from typing import Any, Literal, Self

import httpx

DEFAULT_BASE_URL = "https://apix.pline.ai/v1"
DEFAULT_TIMEOUT = 360.0  # /scrape has a ~300s server-side budget
USER_AGENT = "llama-index-readers-pline"
TERMINAL_JOB_STATUSES = frozenset({"completed", "failed", "cancelled"})
_RETRY_STATUSES = frozenset({429, 503})

JobKind = Literal["crawl", "batch_scrape"]
_JOB_PATHS: dict[str, str] = {"crawl": "/crawl", "batch_scrape": "/batch/scrape"}


class PlineError(Exception):
    """Base error raised by the pline.ai client."""


class PlineAPIError(PlineError):
    """The API answered with an error status."""

    def __init__(
        self, status_code: int, detail: str, request_id: str | None = None
    ) -> None:
        self.status_code = status_code
        self.detail = detail
        self.request_id = request_id
        suffix = f" (request_id={request_id})" if request_id else ""
        super().__init__(f"pline.ai API error {status_code}: {detail}{suffix}")


class PlineJobError(PlineError):
    """A crawl or batch scrape job failed, was cancelled, or did not finish in time."""

    def __init__(self, message: str, job: Mapping[str, Any]) -> None:
        self.job = dict(job)
        super().__init__(message)


class PlineClient:
    """Thin wrapper over the pline.ai HTTP API.

    Args:
        api_key: pline.ai API key. Defaults to the ``PLINE_API_KEY`` env var.
        base_url: API base URL. Defaults to ``PLINE_BASE_URL`` or the public API.
        timeout: Per-request timeout in seconds.
        max_retries: Retries for 429 (session contention / rate limit) and 503.
        http_client: Optional pre-configured ``httpx.Client`` (proxies, transports, tests).

    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = 2,
        http_client: httpx.Client | None = None,
    ) -> None:
        api_key = (api_key or os.environ.get("PLINE_API_KEY", "")).strip()
        if not api_key:
            raise ValueError(
                "A pline.ai API key is required: pass api_key or set PLINE_API_KEY."
            )
        self.api_key = api_key
        self.base_url = (
            base_url or os.environ.get("PLINE_BASE_URL", "").strip() or DEFAULT_BASE_URL
        ).rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries
        self._owns_http = http_client is None
        self._http = http_client or httpx.Client(timeout=timeout)

    # ------------------------------------------------------------------ lifecycle
    def close(self) -> None:
        if self._owns_http:
            self._http.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ------------------------------------------------------------------ transport
    def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Mapping[str, Any] | None = None,
        params: Mapping[str, Any] | None = None,
    ) -> Any:
        headers = {
            "x-api-key": self.api_key,
            "accept": "application/json",
            "user-agent": USER_AGENT,
        }
        attempt = 0
        while True:
            response = self._http.request(
                method,
                f"{self.base_url}{path}",
                json=json_body,
                params=params,
                headers=headers,
                timeout=self.timeout,
            )
            if response.status_code in _RETRY_STATUSES and attempt < self.max_retries:
                attempt += 1
                time.sleep(_retry_delay(response, attempt))
                continue
            break

        try:
            payload = response.json() if response.content else None
        except ValueError:
            payload = response.text

        if response.status_code >= 400:
            raise PlineAPIError(
                response.status_code,
                _error_detail(payload),
                response.headers.get("x-request-id"),
            )
        return payload

    def download(self, url: str) -> bytes:
        """Download a presigned job artifact.

        The API key is deliberately not sent: presigned URLs point at object storage.
        """
        response = self._http.get(url, timeout=600.0, follow_redirects=True)
        response.raise_for_status()
        return response.content

    # ------------------------------------------------------------------ endpoints
    def scrape(self, url: str, **options: Any) -> dict[str, Any]:
        """``POST /scrape``. Options are snake_case (``output``, ``js_render``, ...)."""
        return self._request("POST", "/scrape", json_body={"url": url, **options})

    def map(self, url: str, **options: Any) -> dict[str, Any]:
        """``POST /map``. Options are camelCase (``includeSubdomains``, ``limit``, ...)."""
        return self._request("POST", "/map", json_body={"url": url, **options})

    def search(self, query: str, **options: Any) -> dict[str, Any]:
        """``GET /serp``. Options are snake_case query params (``num_results``, ...)."""
        params: dict[str, Any] = {"query": query}
        for key, value in options.items():
            if value is None:
                continue
            if isinstance(value, bool):
                value = "true" if value else "false"
            elif isinstance(value, (list, tuple)):
                value = ",".join(str(v) for v in value)
            params[key] = value
        return self._request("GET", "/serp", params=params)

    def start_crawl(self, url: str, **options: Any) -> dict[str, Any]:
        """``POST /crawl``; returns ``{"success", "id", ...}`` immediately."""
        return self._request("POST", "/crawl", json_body={"url": url, **options})

    def start_batch_scrape(self, urls: Sequence[str], **options: Any) -> dict[str, Any]:
        """``POST /batch/scrape``; returns ``{"success", "id", ...}`` immediately."""
        return self._request(
            "POST", "/batch/scrape", json_body={"urls": list(urls), **options}
        )

    def get_job(self, kind: JobKind, job_id: str) -> dict[str, Any]:
        """``GET /crawl/{id}`` or ``GET /batch/scrape/{id}``."""
        return self._request("GET", _job_path(kind, job_id))

    def cancel_job(self, kind: JobKind, job_id: str) -> dict[str, Any]:
        """``DELETE /crawl/{id}`` or ``DELETE /batch/scrape/{id}``."""
        return self._request("DELETE", _job_path(kind, job_id))

    def wait_for_job(
        self,
        kind: JobKind,
        job_id: str,
        poll_interval: float = 5.0,
        wait_timeout: float | None = 3600.0,
    ) -> dict[str, Any]:
        """Poll a job until it is terminal; raise ``PlineJobError`` unless it completed."""
        deadline = None if wait_timeout is None else time.monotonic() + wait_timeout
        while True:
            job = self.get_job(kind, job_id)
            status = job.get("status")
            if status == "completed":
                return job
            if status in TERMINAL_JOB_STATUSES:
                raise PlineJobError(
                    f"{kind} job {job_id} {status}: {job.get('error') or 'no detail'}",
                    job,
                )
            if deadline is not None and time.monotonic() >= deadline:
                raise PlineJobError(
                    f"{kind} job {job_id} still {status} after {wait_timeout}s; "
                    "it keeps running server-side and can be fetched later by id",
                    job,
                )
            time.sleep(poll_interval)

    # ------------------------------------------------------------------ convenience
    def crawl(
        self,
        url: str,
        poll_interval: float = 5.0,
        wait_timeout: float | None = 3600.0,
        **options: Any,
    ) -> dict[str, Any]:
        """Start a crawl and wait for it to complete; returns the final job."""
        started = self.start_crawl(url, **options)
        return self.wait_for_job("crawl", started["id"], poll_interval, wait_timeout)

    def batch_scrape(
        self,
        urls: Sequence[str],
        poll_interval: float = 5.0,
        wait_timeout: float | None = 3600.0,
        **options: Any,
    ) -> dict[str, Any]:
        """Start a batch scrape and wait for it to complete; returns the final job."""
        started = self.start_batch_scrape(urls, **options)
        return self.wait_for_job(
            "batch_scrape", started["id"], poll_interval, wait_timeout
        )

    def batch_results(self, job: Mapping[str, Any]) -> list[dict[str, Any]]:
        """Merge a completed batch job's JSONL artifacts into one row per URL.

        Each row carries the JSONL fields (``index``, ``url``, ``success``, ``status``,
        ``finalUrl``, ``error``) plus one key per requested format holding its output.
        """
        rows: dict[int, dict[str, Any]] = {}
        for fmt, artifact_url in artifact_urls(job).items():
            text = self.download(artifact_url).decode("utf-8", "replace")
            for line in text.splitlines():
                if not line.strip():
                    continue
                item = json.loads(line)
                index = int(item.get("index", len(rows)))
                output = item.pop("output", None)
                row = rows.setdefault(index, {**item})
                row[fmt] = output
        return [rows[i] for i in sorted(rows)]

    def crawl_results(
        self, job: Mapping[str, Any], fmt: str = "markdown"
    ) -> Iterator[dict[str, Any]]:
        """Yield ``{"url", "content", "file", "metadata"}`` per page of a crawl ZIP."""
        urls = artifact_urls(job)
        if fmt not in urls:
            raise PlineError(
                f"crawl job has no '{fmt}' artifact; available: {sorted(urls)}"
            )
        archive = zipfile.ZipFile(io.BytesIO(self.download(urls[fmt])))
        names = set(archive.namelist())
        manifest: Any = {}
        if "manifest.json" in names:
            manifest = json.loads(archive.read("manifest.json"))
        by_file = _manifest_by_file(manifest)
        for name in sorted(names):
            if name == "manifest.json" or name.endswith("/"):
                continue
            meta = dict(by_file.get(name, {}))
            url = _first(
                meta, "url", "source_url", "sourceUrl", "final_url", "finalUrl"
            )
            yield {
                "url": url,
                "file": name,
                "content": archive.read(name).decode("utf-8", "replace"),
                "metadata": meta,
            }


# ---------------------------------------------------------------------- helpers
def artifact_urls(job: Mapping[str, Any]) -> dict[str, str]:
    """Return ``{format: presigned_url}`` for a finished crawl / batch job.

    The reference documents ``s3PresignedUrls``; the live API (Dec 2026) returns the
    same mapping under ``links``. Accept either.
    """
    for key in ("s3PresignedUrls", "links"):
        value = job.get(key)
        if isinstance(value, dict) and value:
            return {str(k): str(v) for k, v in value.items() if v}
    return {}


def _job_path(kind: str, job_id: str) -> str:
    if kind not in _JOB_PATHS:
        raise ValueError(f"unknown job kind {kind!r}; use 'crawl' or 'batch_scrape'")
    try:
        parsed = uuid.UUID(str(job_id).strip())
    except ValueError as exc:
        raise ValueError(f"job id must be a UUID, got {job_id!r}") from exc
    return f"{_JOB_PATHS[kind]}/{parsed}"


def _error_detail(payload: Any) -> str:
    if isinstance(payload, dict):
        if payload.get("message"):
            code = payload.get("code") or "ERROR"
            return f"{code}: {payload['message']}"
        if payload.get("detail") is not None:
            detail = payload["detail"]
            return detail if isinstance(detail, str) else json.dumps(detail)
    return str(payload) if payload else "no detail"


def _retry_delay(response: httpx.Response, attempt: int) -> float:
    retry_after = response.headers.get("retry-after")
    if retry_after:
        try:
            return min(float(retry_after), 30.0)
        except ValueError:
            pass
    return min(2.0**attempt, 30.0)


def _first(mapping: Mapping[str, Any], *keys: str) -> Any:
    for key in keys:
        if mapping.get(key):
            return mapping[key]
    return None


def _manifest_by_file(manifest: Any) -> dict[str, dict[str, Any]]:
    """Normalise ``manifest.json`` into ``{file_name: entry}``.

    Accepts a list of entries, an object wrapping such a list, or an object keyed by
    file name, since the reference only says it "maps each file to its source URL and
    page metadata".
    """
    entries: Any = manifest
    if isinstance(manifest, dict):
        for key in ("files", "pages", "entries", "items"):
            if isinstance(manifest.get(key), list):
                entries = manifest[key]
                break
    result: dict[str, dict[str, Any]] = {}
    if isinstance(entries, list):
        for entry in entries:
            if isinstance(entry, dict):
                name = _first(entry, "file", "path", "filename", "name")
                if name:
                    result[str(name)] = entry
    elif isinstance(entries, dict):
        for name, entry in entries.items():
            if isinstance(entry, dict):
                result[name] = entry
            elif isinstance(entry, str):
                result[name] = {"url": entry}
    return result
