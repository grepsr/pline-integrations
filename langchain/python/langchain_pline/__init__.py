"""LangChain integration for pline.ai."""

from importlib import metadata

from langchain_pline.client import (
    PlineAPIError,
    PlineClient,
    PlineError,
    PlineJobError,
)
from langchain_pline.document_loaders import PlineLoader
from langchain_pline.tools import (
    PlineBatchScrape,
    PlineCrawl,
    PlineMap,
    PlineScrape,
    PlineSearch,
)

try:
    __version__ = metadata.version(__package__ or "langchain-pline")
except metadata.PackageNotFoundError:
    __version__ = ""
del metadata

__all__ = [
    "PlineAPIError",
    "PlineBatchScrape",
    "PlineClient",
    "PlineCrawl",
    "PlineError",
    "PlineJobError",
    "PlineLoader",
    "PlineMap",
    "PlineScrape",
    "PlineSearch",
    "__version__",
]
