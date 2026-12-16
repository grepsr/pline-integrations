import io
import json
import zipfile

import httpx
import pytest
import respx
from langchain_core.document_loaders import BaseLoader
from langchain_core.documents import Document

from langchain_pline import PlineError, PlineLoader
from tests.unit_tests.conftest import BASE, JOB_ID

SCRAPE_OK = {
    "request_id": "req_1",
    "session_id": "s1",
    "site_tier": "basic",
    "final_url": "https://example.com/",
    "status": 200,
    "meta_data": {"credits_used": 1},
    "data": {"markdown": "# Hello"},
}


def test_is_a_langchain_loader() -> None:
    assert issubclass(PlineLoader, BaseLoader)


@pytest.mark.parametrize(
    ("args", "kwargs", "match"),
    [
        ((), {}, "Exactly one"),
        ((), {"url": "https://a", "query": "q"}, "Exactly one"),
        (("https://a",), {"url": "https://b"}, "Exactly one"),
        ((), {"query": "q"}, "not query"),
        ((), {"url": "x", "mode": "search"}, "requires query"),
        ((), {"urls": ["https://a"], "mode": "crawl"}, "requires url"),
        ((), {"url": "https://a", "mode": "extract"}, "Unknown mode"),
    ],
)
def test_validates_input_at_construction(args: tuple, kwargs: dict, match: str) -> None:
    with pytest.raises(ValueError, match=match):
        PlineLoader(*args, **kwargs)


@respx.mock
def test_scrape_mode() -> None:
    route = respx.post(f"{BASE}/scrape").respond(json=SCRAPE_OK)
    docs = PlineLoader("https://example.com").load()
    assert json.loads(route.calls.last.request.content)["output"] == ["markdown"]
    assert len(docs) == 1
    doc = docs[0]
    assert isinstance(doc, Document)
    assert doc.page_content == "# Hello"
    assert doc.id == "https://example.com"
    assert doc.metadata["source"] == "https://example.com"
    assert doc.metadata["url"] == "https://example.com"
    assert doc.metadata["mode"] == "scrape"
    assert "credits_used" not in doc.metadata
    assert "request_id" not in doc.metadata


@respx.mock
def test_url_keyword_matches_positional() -> None:
    respx.post(f"{BASE}/scrape").respond(json=SCRAPE_OK)
    assert PlineLoader(url="https://example.com").load()[0].id == "https://example.com"


@respx.mock
def test_params_override_default_output() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"clean_html": "<p>x</p>"}}
    )
    docs = PlineLoader("https://a.com", params={"output": ["clean_html"]}).load()
    assert json.loads(route.calls.last.request.content)["output"] == ["clean_html"]
    assert docs[0].page_content == "<p>x</p>"


@respx.mock
def test_scrape_raises_when_target_blocked() -> None:
    respx.post(f"{BASE}/scrape").respond(json={"status": 403, "data": {}})
    with pytest.raises(PlineError, match="403"):
        PlineLoader("https://a.com").load()


@respx.mock
def test_scrape_with_urls_scrapes_each() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"markdown": "x"}}
    )
    docs = PlineLoader(urls=["https://a.com", "https://b.com"]).load()
    assert len(docs) == 2 and route.call_count == 2


@respx.mock
def test_same_page_twice_has_same_id_and_metadata() -> None:
    respx.post(f"{BASE}/scrape").mock(
        side_effect=[
            httpx.Response(200, json=SCRAPE_OK),
            httpx.Response(
                200, json={**SCRAPE_OK, "request_id": "req_2", "session_id": "s2"}
            ),
        ]
    )
    loader = PlineLoader("https://a.com")
    first, second = loader.load()[0], loader.load()[0]
    assert first.id == second.id == "https://a.com"
    assert first.metadata == second.metadata
    assert first.page_content == second.page_content


@respx.mock
def test_include_request_metadata_opt_in() -> None:
    respx.post(f"{BASE}/scrape").respond(json=SCRAPE_OK)
    doc = PlineLoader("https://a.com", include_request_metadata=True).load()[0]
    assert doc.metadata["request_id"] == "req_1"
    assert doc.metadata["credits_used"] == 1


@respx.mock
def test_batch_scrape_skips_failed_items_and_404s() -> None:
    respx.post(f"{BASE}/batch/scrape").respond(
        202, json={"success": True, "id": JOB_ID}
    )
    respx.get(f"{BASE}/batch/scrape/{JOB_ID}").respond(
        json={
            "id": JOB_ID,
            "status": "completed",
            "links": {"markdown": "https://s3.test/b.jsonl"},
        }
    )
    lines = [
        {
            "index": 0,
            "url": "https://a",
            "success": True,
            "status": 200,
            "output": "# A",
        },
        {"index": 1, "url": "https://b", "success": False, "error": "blocked"},
        {
            "index": 2,
            "url": "https://c",
            "success": True,
            "status": 404,
            "output": "# Not Found",
        },
    ]
    respx.get("https://s3.test/b.jsonl").respond(
        text="\n".join(json.dumps(x) for x in lines)
    )
    docs = PlineLoader(
        urls=["https://a", "https://b", "https://c"],
        mode="batch_scrape",
        poll_interval=0,
    ).load()
    assert [d.page_content for d in docs] == ["# A"]
    assert docs[0].id == "https://a"
    assert "job_id" not in docs[0].metadata


# Shape of manifest.json as returned by the live API (Dec 2026).
LIVE_MANIFEST = {
    "jobId": JOB_ID,
    "status": "completed",
    "pages": [
        {
            "file": "page_0/000000-a.md",
            "url": "https://ex.com/a",
            "sequence": 0,
            "metadata": {
                "title": "A",
                "statusCode": 200,
                "language": "en",
                "description": None,
            },
        },
        {
            "file": "page_1/000001-b.md",
            "url": "https://ex.com/missing",
            "sequence": 1,
            "metadata": {"title": "Not Found", "statusCode": 404},
        },
    ],
    "errors": [],
}


def _crawl_zip() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("manifest.json", json.dumps(LIVE_MANIFEST))
        archive.writestr("page_0/000000-a.md", "# A")
        archive.writestr("page_1/000001-b.md", "# Not Found")
    return buffer.getvalue()


@respx.mock
def test_crawl_mode() -> None:
    start = respx.post(f"{BASE}/crawl").respond(
        202, json={"success": True, "id": JOB_ID}
    )
    respx.get(f"{BASE}/crawl/{JOB_ID}").respond(
        json={
            "id": JOB_ID,
            "status": "completed",
            "links": {"markdown": "https://s3.test/c.zip"},
        }
    )
    respx.get("https://s3.test/c.zip").respond(content=_crawl_zip())
    docs = PlineLoader(
        "https://ex.com",
        mode="crawl",
        params={"limit": 5, "includePaths": ["/a"]},
        poll_interval=0,
    ).load()
    assert json.loads(start.calls.last.request.content) == {
        "url": "https://ex.com",
        "limit": 5,
        "includePaths": ["/a"],
    }
    assert len(docs) == 1
    assert docs[0].page_content == "# A"
    assert docs[0].metadata["source"] == "https://ex.com/a"
    assert docs[0].metadata["title"] == "A"
    assert docs[0].metadata["status"] == 200


@respx.mock
def test_map_mode() -> None:
    respx.post(f"{BASE}/map").respond(
        json={
            "links": [
                {
                    "url": "https://ex.com/deals",
                    "title": "Deals",
                    "type": "product-list",
                }
            ]
        }
    )
    doc = PlineLoader("https://ex.com", mode="map").load()[0]
    assert doc.id == "pline-map:https://ex.com/deals"
    assert doc.metadata["type"] == "product-list"
    assert "Deals" in doc.page_content


@respx.mock
def test_search_mode_takes_the_string_as_query() -> None:
    route = respx.get(f"{BASE}/serp").respond(
        json={
            "organic": [
                {
                    "position": 1,
                    "title": "Best pizza",
                    "link": "https://pizza.com",
                    "snippet": "Hot and fresh",
                    "domain": "pizza.com",
                }
            ]
        }
    )
    doc = PlineLoader("pizza", mode="search", params={"mode": "fast"}).load()[0]
    assert route.calls.last.request.url.params["query"] == "pizza"
    assert doc.page_content == "Best pizza\n\nHot and fresh"
    assert doc.id == "pline-search:https://pizza.com"
    assert doc.metadata["source"] == "https://pizza.com"


@respx.mock
async def test_alazy_load() -> None:
    respx.post(f"{BASE}/scrape").respond(json=SCRAPE_OK)
    docs = [doc async for doc in PlineLoader("https://a.com").alazy_load()]
    assert len(docs) == 1
