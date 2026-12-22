/**
 * pline.ai tools for LangChain.js agents. Mirrors the LangChain Python package's tools.
 *
 * Each tool runs through PlineLoader, so defaults (Markdown output), skip rules and errors match
 * the loader. Results are JSON strings; page content is capped at `maxChars` per page (60,000 by
 * default, like the pline.ai MCP server) and flagged with `truncated` when cut. Errors are thrown:
 * agents built with createAgent / ToolNode return them to the model as error tool messages.
 */

import type { Document } from '@langchain/core/documents';
import { StructuredTool, type ToolParams } from '@langchain/core/tools';
import { z } from 'zod';

import { PlineClient, type PlineOptions } from './client.js';
import { PlineLoader, type PlineLoaderParams } from './document_loaders.js';

const JS_RENDER =
  'Leave unset to let pline.ai decide. true forces a browser (for client-rendered pages); ' +
  'false forbids one (cheapest, fails instead of escalating).';
const ONLY_MAIN = 'Strip navigation, footers and ads (pline.ai default: true).';

export interface PlineToolOptions extends ToolParams {
  /** pline.ai API key. Defaults to the PLINE_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to PLINE_BASE_URL or https://apix.pline.ai/v1. */
  baseUrl?: string;
  /** Extra endpoint options applied to every call (e.g. { proxy_strategy: "basic" }). */
  params?: PlineOptions;
  /** Maximum characters of page content returned per page. Default 60,000. */
  maxChars?: number;
  /** Pre-built client (overrides apiKey / baseUrl). */
  client?: PlineClient;
}

export interface PlineJobToolOptions extends PlineToolOptions {
  /** Seconds between job status checks. Default 5. */
  pollInterval?: number;
  /** Max seconds to wait for the job; null waits forever. */
  waitTimeout?: number | null;
}

/** Shared configuration and helpers for the pline.ai tools. */
abstract class PlineTool extends StructuredTool {
  readonly params: PlineOptions;
  readonly maxChars: number;
  readonly client: PlineClient;

  constructor(fields: PlineToolOptions = {}) {
    super(fields);
    this.params = { ...(fields.params ?? {}) };
    this.maxChars = fields.maxChars ?? 60_000;
    this.client =
      fields.client ?? new PlineClient({ apiKey: fields.apiKey, baseUrl: fields.baseUrl });
  }

  /** Run the loader with this tool's client (so the tool's apiKey / client are honoured). */
  protected load(params: PlineLoaderParams) {
    return new PlineLoader({ ...params, client: this.client }).load();
  }

  protected page(doc: Document): Record<string, unknown> {
    const { source: _source, mode: _mode, ...meta } = doc.metadata;
    const text = doc.pageContent;
    const page: Record<string, unknown> = { ...meta, content: text.slice(0, this.maxChars) };
    if (text.length > this.maxChars)
      Object.assign(page, { truncated: true, total_chars: text.length });
    return page;
  }

  protected metadataOnly(doc: Document, drop: string[]): Record<string, unknown> {
    return Object.fromEntries(Object.entries(doc.metadata).filter(([k]) => !drop.includes(k)));
  }
}

function options(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([, v]) => v !== undefined && v !== null),
  );
}

// ---------------------------------------------------------------------- scrape
const scrapeSchema = z.object({
  url: z.string().describe('Absolute http(s) URL of the page to fetch.'),
  js_render: z.boolean().optional().describe(JS_RENDER),
  only_main_content: z.boolean().optional().describe(ONLY_MAIN),
  geolocation: z
    .string()
    .optional()
    .describe("Fetch as a visitor from this 2-letter country code, e.g. 'US'."),
});

/**
 * Fetch one web page as Markdown with pline.ai.
 *
 * @example
 * const tool = new PlineScrape();
 * await tool.invoke({ url: "https://example.com" });
 */
export class PlineScrape extends PlineTool {
  static lc_name() {
    return 'PlineScrape';
  }

  name = 'pline_scrape';
  description =
    'Fetch a single web page and return its content as clean Markdown, with its final URL and ' +
    'HTTP status. Handles blocked and JavaScript-heavy pages. Input: the page URL.';
  schema = scrapeSchema;

  protected async _call(input: z.output<typeof scrapeSchema>): Promise<string> {
    const { url, ...rest } = input;
    const [doc] = await this.load({ url, params: { ...this.params, ...options(rest) } });
    return JSON.stringify(this.page(doc!));
  }
}

// ---------------------------------------------------------------- batch scrape
const batchScrapeSchema = z.object({
  urls: z.array(z.string()).min(1).max(100).describe('Absolute http(s) URLs to fetch (1-100).'),
  js_render: z.boolean().optional().describe(JS_RENDER),
  only_main_content: z.boolean().optional().describe(ONLY_MAIN),
});

/**
 * Fetch a list of known web pages as Markdown in one pline.ai job.
 *
 * @example
 * await new PlineBatchScrape().invoke({ urls: ["https://example.com/a", "https://example.com/b"] });
 */
export class PlineBatchScrape extends PlineTool {
  static lc_name() {
    return 'PlineBatchScrape';
  }

  name = 'pline_batch_scrape';
  description =
    "Fetch several known web pages at once and return each one's content as Markdown. Pages that " +
    'cannot be fetched (e.g. 404) are left out. Input: a list of page URLs.';
  schema = batchScrapeSchema;
  readonly pollInterval: number;
  readonly waitTimeout: number | null;

  constructor(fields: PlineJobToolOptions = {}) {
    super(fields);
    this.pollInterval = fields.pollInterval ?? 5;
    this.waitTimeout = fields.waitTimeout === undefined ? 600 : fields.waitTimeout;
  }

  protected async _call(input: z.output<typeof batchScrapeSchema>): Promise<string> {
    const { urls, ...rest } = input;
    const docs = await this.load({
      urls,
      mode: 'batch_scrape',
      params: { ...this.params, ...options(rest) },
      pollInterval: this.pollInterval,
      waitTimeout: this.waitTimeout,
    });
    return JSON.stringify(docs.map((d) => this.page(d)));
  }
}

// ----------------------------------------------------------------------- crawl
const crawlSchema = z.object({
  url: z.string().describe('Absolute http(s) URL to start crawling from.'),
  limit: z.number().int().min(1).max(100).default(10).describe('Maximum pages to fetch (1-100).'),
  include_paths: z
    .array(z.string())
    .optional()
    .describe('Regexes; only URL paths matching one are crawled.'),
  exclude_paths: z
    .array(z.string())
    .optional()
    .describe('Regexes; URL paths matching one are skipped.'),
});

/**
 * Crawl a site from a starting URL and return each page as Markdown.
 *
 * @example
 * await new PlineCrawl().invoke({ url: "https://example.com/docs", limit: 5 });
 */
export class PlineCrawl extends PlineTool {
  static lc_name() {
    return 'PlineCrawl';
  }

  name = 'pline_crawl';
  description =
    "Crawl a website by following links from a starting URL and return each page's content as " +
    'Markdown with its URL and title. Use pline_map first to see which URLs exist, and keep ' +
    "'limit' small. Input: the start URL.";
  schema = crawlSchema;
  readonly pollInterval: number;
  readonly waitTimeout: number | null;

  constructor(fields: PlineJobToolOptions = {}) {
    super(fields);
    this.pollInterval = fields.pollInterval ?? 5;
    this.waitTimeout = fields.waitTimeout === undefined ? 900 : fields.waitTimeout;
  }

  protected async _call(input: z.output<typeof crawlSchema>): Promise<string> {
    const docs = await this.load({
      url: input.url,
      mode: 'crawl',
      params: {
        ...this.params,
        limit: input.limit,
        ...options({ includePaths: input.include_paths, excludePaths: input.exclude_paths }),
      },
      pollInterval: this.pollInterval,
      waitTimeout: this.waitTimeout,
    });
    return JSON.stringify(docs.map((d) => this.page(d)));
  }
}

// ------------------------------------------------------------------------- map
const mapSchema = z.object({
  url: z.string().describe('Site or section URL to list pages for.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5000)
    .default(100)
    .describe('Maximum URLs to return (1-5000).'),
});

/**
 * List a site's URLs (with titles and descriptions) without fetching the pages.
 *
 * @example
 * await new PlineMap().invoke({ url: "https://example.com", limit: 50 });
 */
export class PlineMap extends PlineTool {
  static lc_name() {
    return 'PlineMap';
  }

  name = 'pline_map';
  description =
    'List the pages of a website (URL, title, description, page type) from its sitemaps or ' +
    'search, without fetching them. Cheap way to find the right page before scraping or ' +
    'crawling. Input: the site URL.';
  schema = mapSchema;

  protected async _call(input: z.output<typeof mapSchema>): Promise<string> {
    const docs = await this.load({
      url: input.url,
      mode: 'map',
      params: { ...this.params, limit: input.limit },
    });
    return JSON.stringify(docs.map((d) => this.metadataOnly(d, ['source', 'mode'])));
  }
}

// ---------------------------------------------------------------------- search
const searchSchema = z.object({
  query: z.string().describe('The web search query.'),
  num_results: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(5)
    .describe('Number of results to return (1-100).'),
  country: z.string().optional().describe("2-letter country code to search from, e.g. 'US'."),
  language: z.string().optional().describe("2-letter language code, e.g. 'en'."),
  tbs: z
    .enum(['qdr:d', 'qdr:w', 'qdr:m'])
    .optional()
    .describe('Recency filter: past day, week or month.'),
});

/**
 * Search the web with pline.ai and return the organic results.
 *
 * @example
 * await new PlineSearch().invoke({ query: "best vector databases", num_results: 5 });
 */
export class PlineSearch extends PlineTool {
  static lc_name() {
    return 'PlineSearch';
  }

  name = 'pline_search';
  description =
    'Search the web and return the top organic results (URL, title, snippet, position). Use ' +
    'pline_scrape on a result URL to read the full page. Input: a search query.';
  schema = searchSchema;

  protected async _call(input: z.output<typeof searchSchema>): Promise<string> {
    const { query, num_results, ...rest } = input;
    const docs = await this.load({
      query,
      mode: 'search',
      params: { mode: 'fast', ...this.params, num_results, ...options(rest) },
    });
    return JSON.stringify(docs.map((d) => this.metadataOnly(d, ['source', 'mode', 'query'])));
  }
}
