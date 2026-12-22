/**
 * RAG over web pages loaded with PlineLoader.
 *
 * Crawls a site with pline.ai, splits and embeds it through LangChain's indexing API, then retrieves
 * the passages that answer a question. Re-running the indexing step with the same record manager
 * skips pages that did not change.
 *
 *   npm install langchain-pline @langchain/core @langchain/textsplitters @langchain/community \
 *     @langchain/classic @huggingface/transformers
 *   PLINE_API_KEY=... node examples/rag.ts https://quotes.toscrape.com "When was Albert Einstein born?"
 *
 * Embeddings run locally with transformers.js (no key). Swap in any LangChain embeddings
 * (OpenAIEmbeddings, ...) and vector store for production.
 */
import { pipeline } from '@huggingface/transformers';
import { MemoryVectorStore } from '@langchain/classic/vectorstores/memory';
import { InMemoryRecordManager } from '@langchain/community/indexes/memory';
import { Embeddings } from '@langchain/core/embeddings';
import { index } from '@langchain/core/indexing';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { PlineLoader } from 'langchain-pline';

/** transformers.js feature extraction behind LangChain's Embeddings interface. */
class LocalEmbeddings extends Embeddings {
  private extractor = pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');

  constructor() {
    super({});
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const extract = await this.extractor;
    const output = await extract(texts, { pooling: 'mean', normalize: true });
    return output.tolist() as number[][];
  }

  async embedQuery(text: string): Promise<number[]> {
    return (await this.embedDocuments([text]))[0]!;
  }
}

const site = process.argv[2] ?? 'https://quotes.toscrape.com';
const question = process.argv[3] ?? 'When was Albert Einstein born?';

const docs = await new PlineLoader(site, { mode: 'crawl', params: { limit: 10 } }).load();
const chunks = await new RecursiveCharacterTextSplitter({
  chunkSize: 1000,
  chunkOverlap: 100,
}).splitDocuments(docs);

const vectorStore = new MemoryVectorStore(new LocalEmbeddings());
const recordManager = new InMemoryRecordManager();
await recordManager.createSchema();
const stats = await index({
  docsSource: chunks,
  recordManager,
  vectorStore,
  options: { cleanup: 'incremental', sourceIdKey: 'source' },
});
console.log(`indexed ${docs.length} pages as ${chunks.length} chunks:`, stats);

for (const doc of await vectorStore.asRetriever(3).invoke(question)) {
  console.log(`\n${doc.metadata.source}`);
  console.log(doc.pageContent.slice(0, 300));
}
