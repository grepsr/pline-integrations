/**
 * RAG over web pages loaded with PlineReader.
 *
 * Crawls a site with pline.ai, chunks and embeds it, then retrieves the passages that answer a
 * question. Re-running the ingestion with the same docStore only re-embeds pages that changed.
 *
 *   npm install llamaindex-readers-pline llamaindex @llamaindex/huggingface
 *   PLINE_API_KEY=... node examples/rag.ts https://quotes.toscrape.com "When was Albert Einstein born?"
 *
 * Embeddings run locally with Hugging Face (no key). Set Settings.llm to your LLM
 * (@llamaindex/openai, @llamaindex/anthropic, ...) for generated answers.
 */
import { HuggingFaceEmbedding } from '@llamaindex/huggingface';
import {
  DocStoreStrategy,
  IngestionPipeline,
  MetadataMode,
  SentenceSplitter,
  Settings,
  SimpleDocumentStore,
  VectorStoreIndex,
} from 'llamaindex';
import { PlineReader } from 'llamaindex-readers-pline';

const site = process.argv[2] ?? 'https://quotes.toscrape.com';
const question = process.argv[3] ?? 'When was Albert Einstein born?';

Settings.embedModel = new HuggingFaceEmbedding({ modelType: 'Xenova/all-MiniLM-L6-v2' });

const docStore = new SimpleDocumentStore();
const pipeline = new IngestionPipeline({
  // IngestionPipeline calls loadData() with no arguments, so the URL goes in `input`.
  reader: new PlineReader({ mode: 'crawl', params: { limit: 10 }, input: { url: site } }),
  transformations: [
    new SentenceSplitter({ chunkSize: 512, chunkOverlap: 50 }),
    Settings.embedModel,
  ],
  docStore,
  docStoreStrategy: DocStoreStrategy.DUPLICATES_ONLY,
});
const nodes = await pipeline.run();
console.log(
  `ingested ${nodes.length} chunks from ${Object.keys(await docStore.docs()).length} pages`,
);

const index = await VectorStoreIndex.init({ nodes });
for (const result of await index.asRetriever({ similarityTopK: 3 }).retrieve({ query: question })) {
  console.log(`\n[${result.score?.toFixed(3)}] ${result.node.metadata.url}`);
  console.log(result.node.getContent(MetadataMode.NONE).slice(0, 300));
}

// With an LLM configured, uncomment for a generated, cited answer:
// const response = await index.asQueryEngine({ similarityTopK: 3 }).query({ query: question });
// console.log(response.toString(), response.sourceNodes?.map((n) => n.node.metadata.url));
