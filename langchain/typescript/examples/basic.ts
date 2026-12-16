/**
 * Load a page with PlineLoader, list a site's URLs, and call a tool.
 *
 *   npm run build
 *   PLINE_API_KEY=... node examples/basic.ts https://example.com
 */
import { PlineLoader, PlineScrape } from "langchain-pline";

const url = process.argv[2] ?? "https://example.com";

for (const doc of await new PlineLoader(url).load()) {
  console.log(doc.metadata);
  console.log(doc.pageContent.slice(0, 500));
}

const links = await new PlineLoader(url, { mode: "map", params: { limit: 10 } }).load();
console.log(`\nmap found ${links.length} URLs:`);
for (const doc of links) console.log(" -", doc.metadata.source);

const page = await new PlineScrape({ maxChars: 300 }).invoke({ url });
console.log("\npline_scrape tool result:", JSON.parse(page));
