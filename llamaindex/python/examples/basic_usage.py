"""Load a page with PlineReader and print what came back.

PLINE_API_KEY=... uv run python examples/basic_usage.py https://example.com
"""

import sys

from llama_index.readers.pline import PlineReader


def main() -> None:
    url = sys.argv[1] if len(sys.argv) > 1 else "https://example.com"

    docs = PlineReader(mode="scrape").load_data(url=url)
    for doc in docs:
        print(doc.metadata)
        print(doc.text[:500])

    links = PlineReader(mode="map", params={"limit": 10}).load_data(url=url)
    print(f"\nmap found {len(links)} URLs:")
    for doc in links:
        print(" -", doc.metadata["url"])


if __name__ == "__main__":
    main()
