"""Load a page with PlineLoader, list a site's URLs, and call a tool.

PLINE_API_KEY=... uv run python examples/basic_usage.py https://example.com
"""

import sys

from langchain_pline import PlineLoader, PlineScrape


def main() -> None:
    url = sys.argv[1] if len(sys.argv) > 1 else "https://example.com"

    for doc in PlineLoader(url).load():
        print(doc.metadata)
        print(doc.page_content[:500])

    links = PlineLoader(url, mode="map", params={"limit": 10}).load()
    print(f"\nmap found {len(links)} URLs:")
    for doc in links:
        print(" -", doc.metadata["source"])

    page = PlineScrape(max_chars=300).invoke({"url": url})
    print("\npline_scrape tool result:", page)


if __name__ == "__main__":
    main()
