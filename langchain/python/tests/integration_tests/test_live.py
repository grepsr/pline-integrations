"""Live tests against pline.ai. Run with: PLINE_API_KEY=... uv run pytest -m integration"""

import os
from typing import Any

import pytest
from langchain_core.tools import BaseTool
from langchain_tests.integration_tests import ToolsIntegrationTests

from langchain_pline import (
    PlineAPIError,
    PlineBatchScrape,
    PlineCrawl,
    PlineLoader,
    PlineMap,
    PlineScrape,
    PlineSearch,
)

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not os.environ.get("PLINE_API_KEY"), reason="needs PLINE_API_KEY"
    ),
]
SITE = "https://quotes.toscrape.com"


class TestPlineScrapeLive(ToolsIntegrationTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineScrape

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": SITE}


class TestPlineBatchScrapeLive(ToolsIntegrationTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineBatchScrape

    @property
    def tool_constructor_params(self) -> dict[str, Any]:
        return {"poll_interval": 3}

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"urls": [f"{SITE}/page/2/", f"{SITE}/page/3/"]}


class TestPlineCrawlLive(ToolsIntegrationTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineCrawl

    @property
    def tool_constructor_params(self) -> dict[str, Any]:
        return {"poll_interval": 3}

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": SITE, "limit": 2}


class TestPlineMapLive(ToolsIntegrationTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineMap

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"url": SITE, "limit": 3}


class TestPlineSearchLive(ToolsIntegrationTests):
    @property
    def tool_constructor(self) -> type[BaseTool]:
        return PlineSearch

    @property
    def tool_invoke_params_example(self) -> dict[str, Any]:
        return {"query": "quotes to scrape", "num_results": 2}


def test_loader_live_modes() -> None:
    page = PlineLoader(SITE).load()
    assert (
        page[0].id == SITE
        and page[0].metadata["status"] == 200
        and page[0].page_content
    )
    search = PlineLoader(
        "quotes to scrape", mode="search", params={"num_results": 2, "mode": "fast"}
    )
    assert all(d.metadata["source"].startswith("http") for d in search.load())


def test_bad_key_is_a_clear_error() -> None:
    with pytest.raises(PlineAPIError, match="API_KEY_NOT_AUTHORIZED"):
        PlineLoader(SITE, api_key="invalid-key-for-test").load()
