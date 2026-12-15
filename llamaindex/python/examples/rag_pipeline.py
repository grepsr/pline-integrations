"""RAG over web pages loaded with PlineReader.

Crawls a site with pline.ai, chunks and embeds it, then answers questions with sources.
Re-running the ingestion step only re-embeds pages that changed.

    pip install llama-index-readers-pline llama-index-embeddings-fastembed fastembed
    PLINE_API_KEY=... python examples/rag_pipeline.py https://quotes.toscrape.com

Embeddings run locally with FastEmbed. Set ``Settings.llm`` to your LLM (OpenAI,
Anthropic, Ollama, ...) to get generated answers; without one, the retrieved sources
are printed instead.
"""

import sys

from llama_index.core import Settings, VectorStoreIndex
from llama_index.core.ingestion import IngestionPipeline
from llama_index.core.node_parser import SentenceSplitter
from llama_index.core.readers.base import ReaderConfig
from llama_index.core.storage.docstore import SimpleDocumentStore
from llama_index.embeddings.fastembed import FastEmbedEmbedding

from llama_index.readers.pline import PlineReader


def main() -> None:
    site = sys.argv[1] if len(sys.argv) > 1 else "https://quotes.toscrape.com"
    question = sys.argv[2] if len(sys.argv) > 2 else "When was Albert Einstein born?"

    Settings.embed_model = FastEmbedEmbedding(model_name="BAAI/bge-small-en-v1.5")

    docstore = SimpleDocumentStore()
    pipeline = IngestionPipeline(
        readers=[
            ReaderConfig(
                reader=PlineReader(mode="crawl", params={"limit": 10}),
                reader_kwargs={"url": site},
            )
        ],
        transformations=[
            SentenceSplitter(chunk_size=512, chunk_overlap=50),
            Settings.embed_model,
        ],
        docstore=docstore,
    )
    nodes = pipeline.run()
    print(f"ingested {len(nodes)} chunks from {len(docstore.docs)} pages")

    index = VectorStoreIndex(nodes)
    for result in index.as_retriever(similarity_top_k=3).retrieve(question):
        print(f"\n[{result.score:.3f}] {result.metadata['url']}")
        print(result.get_content()[:300])

    # With an LLM configured, uncomment for a generated, cited answer:
    # response = index.as_query_engine(similarity_top_k=3).query(question)
    # print(response, [n.metadata["url"] for n in response.source_nodes])


if __name__ == "__main__":
    main()
