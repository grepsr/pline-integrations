/**
 * Load a page with PlineReader and print what came back.
 *
 *   npm run build
 *   PLINE_API_KEY=... node examples/basic.ts https://example.com
 */
import { PlineReader } from 'llamaindex-readers-pline';

const url = process.argv[2] ?? 'https://example.com';

const docs = await new PlineReader({ mode: 'scrape' }).loadData({ url });
for (const doc of docs) {
  console.log(doc.metadata);
  console.log(doc.text.slice(0, 500));
}

const links = await new PlineReader({ mode: 'map', params: { limit: 10 } }).loadData({ url });
console.log(`\nmap found ${links.length} URLs:`);
for (const doc of links) console.log(' -', doc.metadata.url);
