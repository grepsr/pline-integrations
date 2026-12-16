import io
import json
import zipfile

import httpx
import pytest
import respx
from llama_index.core.readers.base import BasePydanticReader

from llama_index.readers.pline import PlineError, PlineReader
from tests.conftest import BASE, JOB_ID


def test_is_pydantic_reader() -> None:
    assert BasePydanticReader.__name__ in [b.__name__ for b in PlineReader.__mro__]


def test_api_key_is_not_serialized() -> None:
    reader = PlineReader(api_key="secret")
    assert "secret" not in reader.to_json()
    assert "secret" not in repr(reader)


def test_requires_exactly_one_input() -> None:
    reader = PlineReader()
    with pytest.raises(ValueError, match="Exactly one"):
        reader.load_data()
    with pytest.raises(ValueError, match="Exactly one"):
        reader.load_data(url="https://a", query="q")
    with pytest.raises(ValueError, match="query"):
        reader.load_data(query="q")


@respx.mock
def test_positional_input_is_the_url_outside_search_mode() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"markdown": "# Hi"}}
    )
    docs = PlineReader().load_data("https://example.com")
    assert json.loads(route.calls.last.request.content)["url"] == "https://example.com"
    assert docs[0].doc_id == "https://example.com"


@respx.mock
def test_positional_input_is_the_query_in_search_mode() -> None:
    route = respx.get(f"{BASE}/serp").respond(json={"organic": []})
    PlineReader(mode="search").load_data("best pizza")
    assert route.calls.last.request.url.params["query"] == "best pizza"
    # url= still means a URL, so it is rejected in search mode as before.
    with pytest.raises(ValueError, match="requires query"):
        PlineReader(mode="search").load_data(url="best pizza")


def test_positional_input_cannot_be_combined_with_keywords() -> None:
    with pytest.raises(ValueError, match="Exactly one"):
        PlineReader().load_data("https://a.com", url="https://b.com")


@respx.mock
def test_scrape_mode() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={
            "request_id": "req_1",
            "session_id": "s1",
            "final_url": "https://example.com/",
            "status": 200,
            "meta_data": {"credits_used": 1},
            "data": {"markdown": "# Hello"},
        }
    )
    docs = PlineReader().load_data(url="https://example.com")
    assert json.loads(route.calls.last.request.content)["output"] == ["markdown"]
    assert len(docs) == 1
    doc = docs[0]
    assert doc.text == "# Hello"
    assert doc.metadata["url"] == "https://example.com"
    assert doc.doc_id == "https://example.com"
    # Per-request fields are off by default so Document.hash is stable across runs.
    assert "credits_used" not in doc.metadata
    assert "request_id" not in doc.metadata
    assert "status" in doc.excluded_embed_metadata_keys


@respx.mock
def test_scrape_mode_params_override_default_output() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"clean_html": "<p>x</p>"}}
    )
    docs = PlineReader(params={"output": ["clean_html"]}).load_data(url="https://a.com")
    assert json.loads(route.calls.last.request.content)["output"] == ["clean_html"]
    assert docs[0].text == "<p>x</p>"


@respx.mock
def test_scrape_mode_raises_when_target_blocked() -> None:
    respx.post(f"{BASE}/scrape").respond(json={"status": 403, "data": {}})
    with pytest.raises(PlineError, match="403"):
        PlineReader().load_data(url="https://a.com")


@respx.mock
def test_scrape_mode_with_urls_scrapes_each() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"markdown": "x"}}
    )
    docs = PlineReader().load_data(urls=["https://a.com", "https://b.com"])
    assert len(docs) == 2 and route.call_count == 2


@respx.mock
def test_batch_scrape_mode_skips_failed_items() -> None:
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
        text="\n".join(json.dumps(line) for line in lines)
    )
    docs = PlineReader(mode="batch_scrape").load_data(
        urls=["https://a", "https://b", "https://c"]
    )
    assert [d.text for d in docs] == ["# A"]
    assert docs[0].doc_id == "https://a"
    assert "job_id" not in docs[0].metadata


# Shape of manifest.json as returned by the live API (Dec 2026).
LIVE_MANIFEST = {
    "jobId": JOB_ID,
    "sourceUrl": "https://ex.com",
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
                "sourceUrl": "https://ex.com/a",
                "url": "https://ex.com/a",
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
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            "manifest.json",
            json.dumps(LIVE_MANIFEST),
        )
        archive.writestr("page_0/000000-a.md", "# A")
        archive.writestr("page_1/000001-b.md", "# Not Found")
    respx.get("https://s3.test/c.zip").respond(content=buffer.getvalue())

    reader = PlineReader(mode="crawl", params={"limit": 5, "includePaths": ["/a"]})
    docs = reader.load_data(url="https://ex.com")
    assert json.loads(start.calls.last.request.content) == {
        "url": "https://ex.com",
        "limit": 5,
        "includePaths": ["/a"],
    }
    assert len(docs) == 1
    assert docs[0].text == "# A"
    assert docs[0].metadata["url"] == "https://ex.com/a"
    assert docs[0].metadata["title"] == "A"
    assert docs[0].metadata["status"] == 200
    assert docs[0].metadata["language"] == "en"


@respx.mock
def test_map_mode() -> None:
    respx.post(f"{BASE}/map").respond(
        json={
            "success": True,
            "links": [
                {
                    "url": "https://ex.com/deals",
                    "title": "Deals",
                    "type": "product-list",
                }
            ],
        }
    )
    docs = PlineReader(mode="map").load_data(url="https://ex.com")
    assert docs[0].metadata["url"] == "https://ex.com/deals"
    assert docs[0].metadata["type"] == "product-list"
    assert "Deals" in docs[0].text


@respx.mock
def test_search_mode() -> None:
    respx.get(f"{BASE}/serp").respond(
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
    docs = PlineReader(mode="search", params={"mode": "fast"}).load_data(query="pizza")
    assert docs[0].text == "Best pizza\n\nHot and fresh"
    assert docs[0].metadata["url"] == "https://pizza.com"
    assert docs[0].metadata["query"] == "pizza"


SCRAPE_RESPONSES = [
    {
        "request_id": f"req_{i}",
        "session_id": f"s{i}",
        "site_tier": "basic",
        "status": 200,
        "meta_data": {"credits_used": 1},
        "data": {"markdown": "# Same page"},
    }
    for i in range(2)
]


@respx.mock
def test_same_page_twice_has_same_id_and_hash() -> None:
    respx.post(f"{BASE}/scrape").mock(
        side_effect=[httpx.Response(200, json=r) for r in SCRAPE_RESPONSES]
    )
    reader = PlineReader()
    first = reader.load_data(url="https://a.com")[0]
    second = reader.load_data(url="https://a.com")[0]
    assert first.doc_id == second.doc_id == "https://a.com"
    assert first.hash == second.hash


@respx.mock
def test_include_request_metadata_opt_in() -> None:
    respx.post(f"{BASE}/scrape").respond(json=SCRAPE_RESPONSES[0])
    doc = PlineReader(include_request_metadata=True).load_data(url="https://a.com")[0]
    assert doc.metadata["request_id"] == "req_0"
    assert doc.metadata["credits_used"] == 1
    assert "request_id" in doc.excluded_embed_metadata_keys
    assert "request_id" in doc.excluded_llm_metadata_keys


@respx.mock
def test_map_and_search_ids_do_not_clash_with_page_ids() -> None:
    respx.post(f"{BASE}/map").respond(json={"links": [{"url": "https://a.com/x"}]})
    doc = PlineReader(mode="map").load_data(url="https://a.com")[0]
    assert doc.doc_id == "pline-map:https://a.com/x"
