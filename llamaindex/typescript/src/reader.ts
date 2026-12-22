/** pline.ai reader for LlamaIndex.TS. Mirrors the Python package's PlineReader. */

import { Document, type BaseReader } from '@llamaindex/core/schema';

import {
  PlineClient,
  PlineError,
  artifactUrls,
  type PlineOptions,
  type PlineResponse,
} from './client.js';

export type PlineMode = 'scrape' | 'batch_scrape' | 'crawl' | 'map' | 'search';
const MODES: readonly PlineMode[] = ['scrape', 'batch_scrape', 'crawl', 'map', 'search'];

/** Preferred order when a response carries several formats. */
const TEXT_KEYS = ['markdown', 'clean_markdown', 'clean_html', 'html_body', 'html'] as const;
const CRAWL_FORMATS = ['markdown', 'clean_html', 'html', 'links'] as const;
/**
 * Per-request fields: they differ on every call for the same page, so they are only added
 * with includeRequestMetadata (they would otherwise change Document.hash).
 */
const VOLATILE_METADATA = new Set([
  'request_id',
  'session_id',
  'credits_used',
  'job_id',
  'site_tier',
  'proxy_tier',
  'file',
  'screenshot',
]);
/** Operational fields that should not be embedded or shown to the LLM. */
const HIDDEN_METADATA = [...VOLATILE_METADATA, 'status'];
/** Modes whose Documents hold a page's content; their id_ is the bare URL. */
const PAGE_MODES = new Set<PlineMode>(['scrape', 'batch_scrape', 'crawl']);

export interface PlineReaderOptions {
  /** pline.ai API key. Defaults to the PLINE_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to PLINE_BASE_URL or https://apix.pline.ai/v1. */
  baseUrl?: string;
  /**
   * What to run: "scrape" (one page, or each of `urls` in turn), "batch_scrape" (known URLs as
   * one background job), "crawl" (follow links from `url`), "map" (one Document per discovered
   * URL) or "search" (one Document per organic result). Default "scrape".
   */
  mode?: PlineMode;
  /**
   * Options forwarded to the endpoint as-is, in the API's own casing: snake_case for scrape /
   * batch_scrape / search (output, js_render, proxy_strategy, num_results), camelCase for crawl /
   * map (limit, includePaths, scrape).
   */
  params?: PlineOptions;
  /** Seconds between status checks for crawl / batch_scrape jobs. Default 5. */
  pollInterval?: number;
  /** Max seconds to wait for a crawl / batch_scrape job; null waits forever. Default 3600. */
  waitTimeout?: number | null;
  /**
   * Also put per-request fields (request_id, session_id, credits_used, job_id, tiers, screenshot
   * URLs) in Document metadata. Off by default: they change on every call, which changes
   * Document.hash and defeats ingestion-pipeline dedup.
   */
  includeRequestMetadata?: boolean;
  /**
   * Default input for loadData() called with no arguments, as IngestionPipeline's `reader`
   * option does. The TS counterpart of Python's ReaderConfig(reader_kwargs=...).
   */
  input?: PlineLoadInput;
  /** Pre-built client (overrides apiKey / baseUrl). */
  client?: PlineClient;
}

/** Pass exactly one of these to loadData. */
export interface PlineLoadInput {
  /** Page (scrape, batch_scrape), seed URL (crawl) or site (map). */
  url?: string;
  /** URLs to scrape (scrape or batch_scrape mode). */
  urls?: string[];
  /** Search query (search mode). */
  query?: string;
}

/**
 * Load web pages as LlamaIndex Documents with pline.ai.
 *
 * Page documents use the URL as id_ (map / search results use `pline-map:<url>` /
 * `pline-search:<url>`), so re-ingesting a page upserts it.
 *
 * @example
 * const reader = new PlineReader({ mode: "scrape" });
 * const docs = await reader.loadData("https://example.com"); // same as { url: "https://example.com" }
 */
export class PlineReader implements BaseReader<Document> {
  readonly mode: PlineMode;
  readonly params: PlineOptions;
  readonly pollInterval: number;
  readonly waitTimeout: number | null;
  readonly includeRequestMetadata: boolean;
  /** Default input used when loadData() is called without arguments. */
  readonly input: PlineLoadInput | undefined;
  /** The underlying API client, for calls the reader does not wrap. */
  readonly client: PlineClient;

  constructor(options: PlineReaderOptions = {}) {
    const mode = options.mode ?? 'scrape';
    if (!MODES.includes(mode)) {
      throw new Error(`Unknown mode ${JSON.stringify(mode)}; use one of ${MODES.join(', ')}.`);
    }
    this.mode = mode;
    this.params = { ...(options.params ?? {}) };
    this.pollInterval = options.pollInterval ?? 5;
    this.waitTimeout = options.waitTimeout === undefined ? 3600 : options.waitTimeout;
    this.includeRequestMetadata = options.includeRequestMetadata ?? false;
    this.input = options.input ? { ...options.input } : undefined;
    this.client =
      options.client ?? new PlineClient({ apiKey: options.apiKey, baseUrl: options.baseUrl });
  }

  /**
   * Load all Documents. Pass `{ url }`, `{ urls }` or `{ query }`, or a plain string: the URL in
   * scrape / batch_scrape / crawl / map mode, the query in search mode. Without an argument,
   * uses the `input` reader option.
   */
  async loadData(input?: string | PlineLoadInput): Promise<Document[]> {
    const docs: Document[] = [];
    for await (const doc of this.lazyLoadData(input)) docs.push(doc);
    return docs;
  }

  /** Yield Documents one at a time. Takes the same input as loadData. */
  async *lazyLoadData(input?: string | PlineLoadInput): AsyncGenerator<Document> {
    const resolved: PlineLoadInput | undefined =
      typeof input === 'string'
        ? this.mode === 'search'
          ? { query: input }
          : { url: input }
        : input;
    const { url, urls, query } = resolved ?? this.input ?? {};
    if ([url, urls, query].filter((x) => x !== undefined && x !== null).length !== 1) {
      throw new Error('Exactly one of url, query, or urls must be provided.');
    }

    if (this.mode === 'search') {
      if (query == null) throw new Error('search mode requires query.');
      yield* this.search(query);
      return;
    }
    if (query != null) throw new Error(`${this.mode} mode takes url or urls, not query.`);

    if (this.mode === 'scrape') {
      for (const target of urls ?? [url!]) yield await this.scrape(String(target));
    } else if (this.mode === 'batch_scrape') {
      yield* this.batchScrape(urls ?? [String(url)]);
    } else {
      if (url == null) throw new Error(`${this.mode} mode requires url.`);
      yield* this.mode === 'crawl' ? this.crawl(url) : this.map(url);
    }
  }

  // ------------------------------------------------------------------ modes
  private async scrape(url: string): Promise<Document> {
    const response = await this.client.scrape(url, { output: ['markdown'], ...this.params });
    const targetStatus = response.status;
    if (isErrorStatus(targetStatus)) {
      throw new PlineError(
        `pline.ai could not fetch ${url}: target returned ${targetStatus} ` +
          `(request_id=${response.request_id ?? null})`,
      );
    }
    const data: PlineResponse = response.data ?? {};
    if (!Object.values(data).some(Boolean)) {
      console.warn(
        `pline.ai returned no content for ${url}; if the page is client-rendered, ` +
          'retry with params: { js_render: true }',
      );
    }
    return this.document(textFrom(data), 'scrape', {
      url,
      final_url: response.final_url,
      status: targetStatus,
      request_id: response.request_id,
      session_id: response.session_id,
      site_tier: response.site_tier,
      proxy_tier: response.proxy_tier,
      credits_used: response.meta_data?.credits_used,
      partial: response.partial,
      screenshot: data.screenshot || data.screenshot_full_page,
    });
  }

  private async *batchScrape(urls: string[]): AsyncGenerator<Document> {
    const job = await this.client.batchScrape(
      urls,
      { output: ['markdown'], ...this.params },
      { pollInterval: this.pollInterval, waitTimeout: this.waitTimeout },
    );
    for (const row of await this.client.batchResults(job)) {
      // A target 404 comes back as success=true with status=404; skip those too.
      if (!row.success || isErrorStatus(row.status)) {
        console.warn(
          `pline.ai batch item skipped for ${row.url}: status=${row.status} error=${row.error ?? null}`,
        );
        continue;
      }
      yield this.document(textFrom(row), 'batch_scrape', {
        url: row.url,
        final_url: row.finalUrl,
        status: row.status,
        job_id: job.id,
      });
    }
  }

  private async *crawl(url: string): AsyncGenerator<Document> {
    const job = await this.client.crawl(url, this.params, {
      pollInterval: this.pollInterval,
      waitTimeout: this.waitTimeout,
    });
    const available = artifactUrls(job);
    const fmt = CRAWL_FORMATS.find((f) => f in available);
    if (!fmt) {
      throw new PlineError(
        `crawl job ${job.id} produced no text artifact; got ${JSON.stringify(Object.keys(available).sort())}`,
      );
    }
    for (const page of await this.client.crawlResults(job, fmt)) {
      // Manifest entry: {file, url, sequence, metadata: {title, statusCode, language, ...}}
      const pageMeta: PlineResponse = page.metadata.metadata ?? {};
      const status = pageMeta.statusCode;
      if (isErrorStatus(status)) {
        console.warn(`pline.ai crawl page skipped: ${page.url} status=${status}`);
        continue;
      }
      yield this.document(page.content, 'crawl', {
        url: page.url,
        title: pageMeta.title,
        description: pageMeta.description,
        language: pageMeta.language,
        status,
        file: page.file,
        job_id: job.id,
      });
    }
  }

  private async *map(url: string): AsyncGenerator<Document> {
    const response = await this.client.map(url, this.params);
    for (const raw of response.links ?? []) {
      const link: PlineResponse = typeof raw === 'string' ? { url: raw } : raw;
      const text = ['title', 'description', 'url']
        .filter((k) => link[k])
        .map((k) => String(link[k]))
        .join('\n');
      yield this.document(text, 'map', {
        url: link.url,
        title: link.title,
        description: link.description,
        type: link.type,
      });
    }
  }

  private async *search(query: string): AsyncGenerator<Document> {
    const response = await this.client.search(query, this.params);
    for (const result of (response.organic ?? []) as PlineResponse[]) {
      const text =
        textFrom(result) ||
        ['title', 'snippet']
          .filter((k) => result[k])
          .map((k) => String(result[k]))
          .join('\n\n');
      yield this.document(text, 'search', {
        url: result.link,
        title: result.title,
        snippet: result.snippet,
        domain: result.domain,
        position: result.position,
        query,
      });
    }
  }

  // ---------------------------------------------------------------- helpers
  private document(text: string, mode: PlineMode, metadata: Record<string, unknown>): Document {
    const clean: Record<string, unknown> = { source: 'pline', mode };
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined || value === null) continue;
      if (!this.includeRequestMetadata && VOLATILE_METADATA.has(key)) continue;
      clean[key] = value;
    }
    const hidden = HIDDEN_METADATA.filter((key) => key in clean);
    const url = clean.url ? String(clean.url) : undefined;
    return new Document({
      text: text || '',
      metadata: clean,
      excludedEmbedMetadataKeys: hidden,
      excludedLlmMetadataKeys: hidden,
      // Stable id so ingestion pipelines / docstores upsert instead of duplicate.
      ...(url ? { id_: PAGE_MODES.has(mode) ? url : `pline-${mode}:${url}` } : {}),
    });
  }
}

function isErrorStatus(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400;
}

function textFrom(data: PlineResponse): string {
  for (const key of TEXT_KEYS) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  const links = data.links;
  if (Array.isArray(links) && links.length) return links.map(String).join('\n');
  return '';
}
