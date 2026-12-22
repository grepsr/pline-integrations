/** pline.ai document loader for LangChain.js. Mirrors the LangChain Python package's PlineLoader. */

import { BaseDocumentLoader } from '@langchain/core/document_loaders/base';
import { Document } from '@langchain/core/documents';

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
 * Per-request fields: they differ on every call for the same page, so they are only added with
 * includeRequestMetadata. LangChain's indexing API hashes metadata, so keeping them would make every
 * page look changed on every run.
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
/** Modes whose Documents hold a page's content; their id is the bare URL. */
const PAGE_MODES = new Set<PlineMode>(['scrape', 'batch_scrape', 'crawl']);

export interface PlineLoaderOptions {
  /** "scrape" (default), "batch_scrape", "crawl", "map" or "search". */
  mode?: PlineMode;
  /**
   * Options forwarded to the endpoint as-is, in the API's own casing: snake_case for scrape /
   * batch_scrape / search (output, js_render, proxy_strategy, num_results), camelCase for crawl /
   * map (limit, includePaths, scrape). See https://apidocs.pline.ai/.
   */
  params?: PlineOptions;
  /** pline.ai API key. Defaults to the PLINE_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to PLINE_BASE_URL or https://apix.pline.ai/v1. */
  baseUrl?: string;
  /** Seconds between status checks for crawl / batch_scrape jobs. Default 5. */
  pollInterval?: number;
  /** Max seconds to wait for a crawl / batch_scrape job; null waits forever. Default 3600. */
  waitTimeout?: number | null;
  /**
   * Also keep per-request fields (request_id, session_id, credits_used, job_id, tiers, screenshot
   * URLs) in metadata. Off by default: they change on every call, which defeats the indexing API's
   * change detection.
   */
  includeRequestMetadata?: boolean;
  /** Pre-built client (overrides apiKey / baseUrl). */
  client?: PlineClient;
}

export interface PlineLoaderParams extends PlineLoaderOptions {
  /** Page (scrape, batch_scrape), seed URL (crawl) or site (map). */
  url?: string;
  /** URLs to scrape (scrape or batch_scrape mode). */
  urls?: string[];
  /** Search query (search mode). */
  query?: string;
}

/**
 * Load web pages as LangChain Documents with pline.ai.
 *
 * Documents carry `source` (the page URL, LangChain's convention), `url`, `mode` and the endpoint's
 * stable fields. Page documents use the URL as `id`; map and search results use `pline-map:<url>`
 * and `pline-search:<url>`.
 *
 * @example
 * const docs = await new PlineLoader("https://example.com").load(); // same as { url: "https://example.com" }
 * const results = await new PlineLoader("best pizza", { mode: "search" }).load(); // a string is the query
 */
export class PlineLoader extends BaseDocumentLoader {
  readonly url: string | undefined;
  readonly urls: string[] | undefined;
  readonly query: string | undefined;
  readonly mode: PlineMode;
  readonly params: PlineOptions;
  readonly pollInterval: number;
  readonly waitTimeout: number | null;
  readonly includeRequestMetadata: boolean;
  /** The underlying API client, for calls the loader does not wrap. */
  readonly client: PlineClient;

  /**
   * @param input A string (the URL in every mode except search, where it is the query) or
   *   `{ url | urls | query, ...options }`.
   * @param options Loader options when `input` is a string.
   */
  constructor(input: string | PlineLoaderParams, options: PlineLoaderOptions = {}) {
    super();
    const params: PlineLoaderParams = typeof input === 'string' ? { ...options } : { ...input };
    const mode = params.mode ?? 'scrape';
    if (!MODES.includes(mode)) {
      throw new Error(`Unknown mode ${JSON.stringify(mode)}; use one of ${MODES.join(', ')}.`);
    }
    if (typeof input === 'string') {
      if (mode === 'search') params.query = input;
      else params.url = input;
    }
    const { url, urls, query } = params;
    if ([url, urls, query].filter((x) => x !== undefined && x !== null).length !== 1) {
      throw new Error('Exactly one of url, query, or urls must be provided.');
    }
    if (mode === 'search' && query == null) throw new Error('search mode requires query.');
    if (mode !== 'search' && query != null)
      throw new Error(`${mode} mode takes url or urls, not query.`);
    if ((mode === 'crawl' || mode === 'map') && url == null)
      throw new Error(`${mode} mode requires url.`);

    this.url = url ?? undefined;
    this.urls = urls ? [...urls] : undefined;
    this.query = query ?? undefined;
    this.mode = mode;
    this.params = { ...(params.params ?? {}) };
    this.pollInterval = params.pollInterval ?? 5;
    this.waitTimeout = params.waitTimeout === undefined ? 3600 : params.waitTimeout;
    this.includeRequestMetadata = params.includeRequestMetadata ?? false;
    this.client =
      params.client ?? new PlineClient({ apiKey: params.apiKey, baseUrl: params.baseUrl });
  }

  /** Load all Documents. */
  async load(): Promise<Document[]> {
    const docs: Document[] = [];
    for await (const doc of this.lazyLoad()) docs.push(doc);
    return docs;
  }

  /** Yield Documents one at a time. */
  async *lazyLoad(): AsyncGenerator<Document> {
    switch (this.mode) {
      case 'search':
        yield* this.search(this.query!);
        return;
      case 'scrape':
        for (const target of this.urls ?? [this.url!]) yield await this.scrape(target);
        return;
      case 'batch_scrape':
        yield* this.batchScrape(this.urls ?? [this.url!]);
        return;
      case 'crawl':
        yield* this.crawl(this.url!);
        return;
      case 'map':
        yield* this.map(this.url!);
        return;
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
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined || value === null) continue;
      if (!this.includeRequestMetadata && VOLATILE_METADATA.has(key)) continue;
      clean[key] = value;
    }
    const url = clean.url ? String(clean.url) : undefined;
    // LangChain convention: `source` is the document's origin (here, the page URL).
    const ordered = url ? { source: url, mode, ...clean } : { mode, ...clean };
    return new Document({
      pageContent: text || '',
      metadata: ordered,
      // Stable id so vector stores / the indexing API upsert instead of duplicate.
      ...(url ? { id: PAGE_MODES.has(mode) ? url : `pline-${mode}:${url}` } : {}),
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
