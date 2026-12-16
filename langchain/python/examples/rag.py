"""RAG over web pages loaded with PlineLoader.

Crawls a site with pline.ai, splits and embeds it through LangChain's indexing API, then
retrieves the passages that answer a question. Re-running the indexing step with the same
record manager skips pages that did not change.

    pip install langchain-pline langchain-text-splitters fastembed
    PLINE_API_KEY=... python examples/rag.py https://quotes.toscrape.com "When was Albert Einstein born?"

Embeddings run locally with fastembed (no key). Swap in any LangChain embeddings
(OpenAIEmbeddings, ...) and vector store for production.
"""

import sys

from fastembed import TextEmbedding
from langchain_core.embeddings import Embeddings
from langchain_core.indexing import InMemoryRecordManager, index
from langchain_core.vectorstores import InMemoryVectorStore
from langchain_text_splitters import RecursiveCharacterTextSplitter

from langchain_pline import PlineLoader


class LocalEmbeddings(Embeddings):
    """fastembed behind LangChain's Embeddings interface."""

    def __init__(self, model_name: str = "BAAI/bge-small-en-v1.5") -> None:
        self.model = TextEmbedding(model_name)

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [vector.tolist() for vector in self.model.embed(texts)]

    def embed_query(self, text: str) -> list[float]:
        return self.embed_documents([text])[0]


def main() -> None:
    site = sys.argv[1] if len(sys.argv) > 1 else "https://quotes.toscrape.com"
    question = sys.argv[2] if len(sys.argv) > 2 else "When was Albert Einstein born?"

    docs = PlineLoader(site, mode="crawl", params={"limit": 10}).load()
    chunks = RecursiveCharacterTextSplitter(
        chunk_size=1000, chunk_overlap=100
    ).split_documents(docs)

    vector_store = InMemoryVectorStore(LocalEmbeddings())
    record_manager = InMemoryRecordManager("pline-example")
    record_manager.create_schema()
    stats = index(
        chunks,
        record_manager,
        vector_store,
        cleanup="incremental",
        source_id_key="source",
        key_encoder="sha256",
    )
    print(f"indexed {len(docs)} pages as {len(chunks)} chunks: {stats}")

    for doc in vector_store.as_retriever(search_kwargs={"k": 3}).invoke(question):
        print(f"\n{doc.metadata['source']}")
        print(doc.page_content[:300])


if __name__ == "__main__":
    main()
