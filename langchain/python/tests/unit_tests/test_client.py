import io
import json
import zipfile

import httpx
import pytest
import respx

from langchain_pline import PlineAPIError, PlineClient, PlineJobError
from langchain_pline.client import artifact_urls
from tests.unit_tests.conftest import BASE, JOB_ID


def test_requires_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PLINE_API_KEY")
    with pytest.raises(ValueError, match="PLINE_API_KEY"):
        PlineClient()


def test_base_url_defaults_to_public_api(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PLINE_BASE_URL")
    assert PlineClient().base_url == "https://apix.pline.ai/v1"


@respx.mock
def test_scrape_sends_key_and_body() -> None:
    route = respx.post(f"{BASE}/scrape").respond(json={"status": 200, "data": {}})
    PlineClient().scrape("https://example.com", output=["markdown"], js_render=True)
    request = route.calls.last.request
    assert request.headers["x-api-key"] == "test-key"
    assert json.loads(request.content) == {
        "url": "https://example.com",
        "output": ["markdown"],
        "js_render": True,
    }


@respx.mock
def test_search_encodes_query_params() -> None:
    route = respx.get(f"{BASE}/serp").respond(json={"organic": []})
    PlineClient().search(
        "pizza", num_results=5, only_main_content=False, output=["html", "links"]
    )
    params = route.calls.last.request.url.params
    assert params["query"] == "pizza"
    assert params["num_results"] == "5"
    assert params["only_main_content"] == "false"
    assert params["output"] == "html,links"


@respx.mock
def test_error_detail_is_surfaced() -> None:
    respx.post(f"{BASE}/scrape").respond(
        422, json={"detail": "output: unknown format"}, headers={"x-request-id": "r1"}
    )
    with pytest.raises(PlineAPIError) as info:
        PlineClient().scrape("https://example.com", output=["pdf"])
    assert info.value.status_code == 422
    assert "unknown format" in str(info.value)
    assert info.value.request_id == "r1"


@respx.mock
def test_retries_on_429() -> None:
    route = respx.post(f"{BASE}/scrape").mock(
        side_effect=[httpx.Response(429), httpx.Response(200, json={"data": {}})]
    )
    PlineClient().scrape("https://example.com")
    assert route.call_count == 2


def test_job_id_must_be_uuid() -> None:
    with pytest.raises(ValueError, match="UUID"):
        PlineClient().get_job("crawl", "../etc")


@respx.mock
def test_wait_for_job_polls_until_complete() -> None:
    respx.get(f"{BASE}/crawl/{JOB_ID}").mock(
        side_effect=[
            httpx.Response(200, json={"id": JOB_ID, "status": "scraping"}),
            httpx.Response(200, json={"id": JOB_ID, "status": "completed"}),
        ]
    )
    job = PlineClient().wait_for_job("crawl", JOB_ID, poll_interval=0)
    assert job["status"] == "completed"


@respx.mock
def test_wait_for_job_raises_on_failure() -> None:
    respx.get(f"{BASE}/batch/scrape/{JOB_ID}").respond(
        json={"id": JOB_ID, "status": "failed", "error": "boom"}
    )
    with pytest.raises(PlineJobError, match="boom"):
        PlineClient().wait_for_job("batch_scrape", JOB_ID)


@respx.mock
def test_batch_results_merge_formats_by_index() -> None:
    md = "\n".join(
        json.dumps(line)
        for line in [
            {"index": 1, "url": "https://b", "success": True, "output": "# B"},
            {"index": 0, "url": "https://a", "success": True, "output": "# A"},
        ]
    )
    links = json.dumps(
        {"index": 0, "url": "https://a", "success": True, "output": ["x"]}
    )
    respx.get("https://s3.test/md.jsonl").respond(text=md)
    respx.get("https://s3.test/links.jsonl").respond(text=links)
    job = {
        "s3PresignedUrls": {
            "markdown": "https://s3.test/md.jsonl",
            "links": "https://s3.test/links.jsonl",
        }
    }
    rows = PlineClient().batch_results(job)
    assert [r["url"] for r in rows] == ["https://a", "https://b"]
    assert rows[0]["markdown"] == "# A" and rows[0]["links"] == ["x"]


@respx.mock
def test_download_does_not_leak_api_key() -> None:
    route = respx.get("https://s3.test/x").respond(content=b"ok")
    PlineClient().download("https://s3.test/x")
    assert "x-api-key" not in route.calls.last.request.headers


@pytest.mark.parametrize(
    "manifest",
    [
        [{"file": "page_1/0001-a.md", "url": "https://ex.com/a"}],
        {"files": [{"path": "page_1/0001-a.md", "url": "https://ex.com/a"}]},
        {"page_1/0001-a.md": {"url": "https://ex.com/a"}},
        {"page_1/0001-a.md": "https://ex.com/a"},
    ],
)
@respx.mock
def test_crawl_results_read_zip_and_manifest(manifest: object) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
        archive.writestr("page_1/0001-a.md", "# Page A")
    respx.get("https://s3.test/crawl.zip").respond(content=buffer.getvalue())
    job = {"s3PresignedUrls": {"markdown": "https://s3.test/crawl.zip"}}
    pages = list(PlineClient().crawl_results(job, "markdown"))
    assert pages == [
        {
            "url": "https://ex.com/a",
            "file": "page_1/0001-a.md",
            "content": "# Page A",
            "metadata": pages[0]["metadata"],
        }
    ]


def test_artifact_urls_accepts_documented_and_live_keys() -> None:
    assert artifact_urls({"s3PresignedUrls": {"markdown": "u1"}}) == {"markdown": "u1"}
    assert artifact_urls({"links": {"markdown": "u2"}}) == {"markdown": "u2"}
    assert artifact_urls({"status": "completed"}) == {}


@respx.mock
def test_identifies_as_langchain_pline() -> None:
    route = respx.post(f"{BASE}/scrape").respond(json={"data": {}})
    PlineClient().scrape("https://example.com")
    assert route.calls.last.request.headers["user-agent"] == "langchain-pline"


@respx.mock
def test_auth_failure_carries_pline_message() -> None:
    respx.post(f"{BASE}/scrape").respond(
        403,
        json={
            "code": "API_KEY_NOT_AUTHORIZED",
            "message": "The API key is not authorized. Check your API key and workspace status.",
        },
    )
    with pytest.raises(PlineAPIError) as info:
        PlineClient().scrape("https://example.com")
    assert info.value.status_code == 403
    assert "API_KEY_NOT_AUTHORIZED" in str(info.value)


@respx.mock
def test_rate_limit_raised_once_retries_are_used_up() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        429, json={"detail": "rate limit exceeded"}
    )
    with pytest.raises(PlineAPIError) as info:
        PlineClient(max_retries=2).scrape("https://example.com")
    assert info.value.status_code == 429
    assert "rate limit exceeded" in str(info.value)
    assert route.call_count == 3
