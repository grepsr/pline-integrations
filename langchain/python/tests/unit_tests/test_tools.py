import json
from typing import Any

import respx
from langchain_core.messages import ToolMessage
from langchain_core.tools import BaseTool
from langchain_tests.unit_tests import ToolsUnitTests

from langchain_pline import (
    PlineBatchScrape,
    PlineCrawl,
    PlineMap,
    PlineScrape,
    PlineSearch,
)
from tests.unit_tests.conftest import BASE, JOB_ID


# ------------------------------------------------- LangChain standard unit tests
class _EnvKey:
    @property
    def init_from_env_params(
        self,
    ) -> tuple[dict[str, str], dict[str, Any], dict[str, Any]]:
        return {"PLINE_API_KEY": "env-key"}, {}, {"api_key": "env-key"}


class TestPlineScrapeStandard(_EnvKey, ToolsUnitTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineScrape

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": "https://example.com"}


class TestPlineBatchScrapeStandard(_EnvKey, ToolsUnitTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineBatchScrape

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"urls": ["https://example.com/a", "https://example.com/b"]}


class TestPlineCrawlStandard(_EnvKey, ToolsUnitTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineCrawl

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": "https://example.com", "limit": 3}


class TestPlineMapStandard(_EnvKey, ToolsUnitTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineMap

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": "https://example.com", "limit": 10}


class TestPlineSearchStandard(_EnvKey, ToolsUnitTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineSearch

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"query": "web scraping api", "num_results": 3}


# ---------------------------------------------------------------- behaviour
@respx.mock
def test_scrape_returns_page_content_and_metadata() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={
            "status": 200,
            "final_url": "https://example.com/",
            "data": {"markdown": "# Hi"},
        }
    )
    result = PlineScrape().invoke({"url": "https://example.com", "js_render": True})
    assert json.loads(route.calls.last.request.content)["js_render"] is True
    assert result == {
        "url": "https://example.com",
        "final_url": "https://example.com/",
        "status": 200,
        "content": "# Hi",
    }


@respx.mock
def test_tool_level_params_apply_to_every_call() -> None:
    route = respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"markdown": "x"}}
    )
    PlineScrape(params={"proxy_strategy": "basic"}).invoke(
        {"url": "https://example.com"}
    )
    assert json.loads(route.calls.last.request.content)["proxy_strategy"] == "basic"


@respx.mock
def test_long_pages_are_truncated_and_flagged() -> None:
    respx.post(f"{BASE}/scrape").respond(
        json={"status": 200, "data": {"markdown": "a" * 50}}
    )
    result = PlineScrape(max_chars=10).invoke({"url": "https://example.com"})
    assert result["content"] == "a" * 10
    assert result["truncated"] is True and result["total_chars"] == 50


@respx.mock
def test_errors_are_returned_to_the_agent() -> None:
    respx.post(f"{BASE}/scrape").respond(
        403,
        json={
            "code": "API_KEY_NOT_AUTHORIZED",
            "message": "The API key is not authorized.",
        },
    )
    message = PlineScrape().invoke(
        {
            "name": "pline_scrape",
            "args": {"url": "https://example.com"},
            "id": "call_1",
            "type": "tool_call",
        }
    )
    assert isinstance(message, ToolMessage)
    assert message.status == "error"
    assert "API_KEY_NOT_AUTHORIZED" in message.content


@respx.mock
def test_crawl_maps_arguments_to_api_fields() -> None:
    start = respx.post(f"{BASE}/crawl").respond(
        202, json={"success": True, "id": JOB_ID}
    )
    respx.get(f"{BASE}/crawl/{JOB_ID}").respond(
        json={"id": JOB_ID, "status": "failed", "error": "stop here"}
    )
    # A tool call (not plain args) returns the job error as a ToolMessage instead of raising.
    message = PlineCrawl(poll_interval=0).invoke(
        {
            "name": "pline_crawl",
            "args": {"url": "https://ex.com", "limit": 3, "include_paths": ["^/blog/"]},
            "id": "call_2",
            "type": "tool_call",
        }
    )
    assert json.loads(start.calls.last.request.content) == {
        "url": "https://ex.com",
        "limit": 3,
        "includePaths": ["^/blog/"],
    }
    assert "stop here" in message.content


@respx.mock
def test_map_returns_link_metadata() -> None:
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
    assert PlineMap().invoke({"url": "https://ex.com"}) == [
        {"url": "https://ex.com/deals", "title": "Deals", "type": "product-list"}
    ]


@respx.mock
def test_search_defaults_to_fast_mode_and_returns_results() -> None:
    route = respx.get(f"{BASE}/serp").respond(
        json={
            "organic": [
                {
                    "position": 1,
                    "title": "T",
                    "link": "https://t.com",
                    "snippet": "S",
                    "domain": "t.com",
                }
            ]
        }
    )
    result = PlineSearch().invoke({"query": "q", "num_results": 3})
    params = route.calls.last.request.url.params
    assert params["mode"] == "fast" and params["num_results"] == "3"
    assert result == [
        {
            "url": "https://t.com",
            "title": "T",
            "snippet": "S",
            "domain": "t.com",
            "position": 1,
        }
    ]
