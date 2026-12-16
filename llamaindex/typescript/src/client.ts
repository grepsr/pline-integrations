/**
 * Minimal client for the pline.ai API (https://apidocs.pline.ai/).
 *
 *   POST /scrape                      -> PlineClient.scrape
 *   POST /batch/scrape (+ GET/DELETE) -> PlineClient.startBatchScrape / batchScrape
 *   POST /crawl (+ GET/DELETE)        -> PlineClient.startCrawl / crawl
 *   POST /map                         -> PlineClient.map
 *   GET  /serp                        -> PlineClient.search
 *
 * Request options are passed through unchanged, in the casing the API expects
 * (snake_case for /scrape, /batch/scrape and /serp; camelCase for /crawl and /map).
 * The API rejects unknown fields with a 422 naming the field, so the client does not
 * duplicate that validation. Mirrors the Python package's PlineClient.
 */

import { unzipSync } from "fflate";

export const DEFAULT_BASE_URL = "https://apix.pline.ai/v1";
/** Seconds. /scrape has a ~300s server-side budget. */
export const DEFAULT_TIMEOUT = 360;
/** Identifies TypeScript-package traffic in pline.ai logs (Python sends llama-index-readers-pline). */
export const USER_AGENT = "llamaindex-readers-pline-ts";
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
const RETRY_STATUSES = new Set([429, 503]);
const JOB_PATHS = { crawl: "/crawl", batch_scrape: "/batch/scrape" } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type JobKind = keyof typeof JOB_PATHS;
/** A JSON object returned by the API. */
export type PlineResponse = Record<string, any>;
/** Endpoint options, passed through as-is in the API's own casing. */
export type PlineOptions = Record<string, unknown>;

export interface WaitOptions {
  /** Seconds between status checks. Default 5. */
  pollInterval?: number;
  /** Max seconds to wait; null waits forever. Default 3600. */
  waitTimeout?: number | null;
}

export interface CrawlPage {
  url: string | null;
  file: string;
  content: string;
  /** The page's manifest.json entry: {file, url, sequence, metadata: {title, statusCode, ...}}. */
  metadata: Record<string, any>;
}

/** Base error raised by the pline.ai client. */
export class PlineError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PlineError";
  }
}

/** The API answered with an error status. */
export class PlineAPIError extends PlineError {
  readonly statusCode: number;
  readonly detail: string;
  readonly requestId: string | null;

  constructor(statusCode: number, detail: string, requestId: string | null = null) {
    const suffix = requestId ? ` (request_id=${requestId})` : "";
    super(`pline.ai API error ${statusCode}: ${detail}${suffix}`);
    this.name = "PlineAPIError";
    this.statusCode = statusCode;
    this.detail = detail;
    this.requestId = requestId;
  }
}

/** A crawl or batch scrape job failed, was cancelled, or did not finish in time. */
export class PlineJobError extends PlineError {
  readonly job: PlineResponse;

  constructor(message: string, job: PlineResponse) {
    super(message);
    this.name = "PlineJobError";
    this.job = { ...job };
  }
}

export interface PlineClientOptions {
  /** pline.ai API key. Defaults to the PLINE_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to PLINE_BASE_URL or https://apix.pline.ai/v1. */
  baseUrl?: string;
  /** Per-request timeout in seconds. Default 360. */
  timeout?: number;
  /** Retries for 429 (session contention / rate limit) and 503. Default 2. */
  maxRetries?: number;
  /** Custom fetch implementation (proxies, other runtimes, tests). Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
}

/** Thin wrapper over the pline.ai HTTP API. */
export class PlineClient {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: PlineClientOptions = {}) {
    const apiKey = (options.apiKey ?? env("PLINE_API_KEY") ?? "").trim();
    if (!apiKey) {
      throw new Error("A pline.ai API key is required: pass apiKey or set PLINE_API_KEY.");
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl || env("PLINE_BASE_URL")?.trim() || DEFAULT_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.maxRetries = options.maxRetries ?? 2;
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (!fetchFn) throw new Error("No fetch implementation available; pass options.fetch.");
    this.fetchFn = fetchFn;
  }

  // ---------------------------------------------------------------- transport
  private async request(
    method: string,
    path: string,
    init: { body?: PlineOptions; query?: URLSearchParams } = {},
  ): Promise<any> {
    const url = `${this.baseUrl}${path}${init.query ? `?${init.query}` : ""}`;
    const headers: Record<string, string> = {
      "x-api-key": this.apiKey,
      accept: "application/json",
      "user-agent": USER_AGENT,
    };
    if (init.body !== undefined) headers["content-type"] = "application/json";

    let attempt = 0;
    let response: Response;
    for (;;) {
      try {
        response = await this.fetchFn(url, {
          method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal: AbortSignal.timeout(this.timeout * 1000),
        });
      } catch (error) {
        throw new PlineError(`pline.ai request failed: ${method} ${path}: ${messageOf(error)}`, {
          cause: error,
        });
      }
      if (RETRY_STATUSES.has(response.status) && attempt < this.maxRetries) {
        attempt += 1;
        // Discard the body without awaiting: on a tee'd/cloned body, cancel() only settles
        // once every branch is cancelled, which a custom fetch may never do.
        response.body?.cancel().catch(() => {});
        await sleep(retryDelay(response, attempt));
        continue;
      }
      break;
    }

    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (response.status >= 400) {
      throw new PlineAPIError(
        response.status,
        errorDetail(payload),
        response.headers.get("x-request-id"),
      );
    }
    return payload;
  }

  /**
   * Download a presigned job artifact. The API key is deliberately not sent:
   * presigned URLs point at object storage.
   */
  async download(url: string): Promise<Uint8Array> {
    let response: Response;
    try {
      response = await this.fetchFn(url, { signal: AbortSignal.timeout(600_000) });
    } catch (error) {
      throw new PlineError(`pline.ai artifact download failed: ${messageOf(error)}`, {
        cause: error,
      });
    }
    if (!response.ok) {
      throw new PlineError(
        `pline.ai artifact download failed: HTTP ${response.status} (the signed link may have expired)`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  // ---------------------------------------------------------------- endpoints
  /** POST /scrape. Options are snake_case (output, js_render, ...). */
  scrape(url: string, options: PlineOptions = {}): Promise<PlineResponse> {
    return this.request("POST", "/scrape", { body: { url, ...options } });
  }

  /** POST /map. Options are camelCase (includeSubdomains, limit, ...). */
  map(url: string, options: PlineOptions = {}): Promise<PlineResponse> {
    return this.request("POST", "/map", { body: { url, ...options } });
  }

  /** GET /serp. Options are snake_case query params (num_results, ...). */
  search(query: string, options: PlineOptions = {}): Promise<PlineResponse> {
    const params = new URLSearchParams({ query });
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined || value === null) continue;
      params.set(key, Array.isArray(value) ? value.map(String).join(",") : String(value));
    }
    return this.request("GET", "/serp", { query: params });
  }

  /** POST /crawl; returns {success, id, ...} immediately. */
  startCrawl(url: string, options: PlineOptions = {}): Promise<PlineResponse> {
    return this.request("POST", "/crawl", { body: { url, ...options } });
  }

  /** POST /batch/scrape; returns {success, id, ...} immediately. */
  startBatchScrape(urls: string[], options: PlineOptions = {}): Promise<PlineResponse> {
    return this.request("POST", "/batch/scrape", { body: { urls: [...urls], ...options } });
  }

  /** GET /crawl/{id} or GET /batch/scrape/{id}. */
  getJob(kind: JobKind, jobId: string): Promise<PlineResponse> {
    return this.request("GET", jobPath(kind, jobId));
  }

  /** DELETE /crawl/{id} or DELETE /batch/scrape/{id}. */
  cancelJob(kind: JobKind, jobId: string): Promise<PlineResponse> {
    return this.request("DELETE", jobPath(kind, jobId));
  }

  /** Poll a job until it is terminal; throws PlineJobError unless it completed. */
  async waitForJob(kind: JobKind, jobId: string, wait: WaitOptions = {}): Promise<PlineResponse> {
    const pollInterval = wait.pollInterval ?? 5;
    const waitTimeout = wait.waitTimeout === undefined ? 3600 : wait.waitTimeout;
    const deadline = waitTimeout === null ? null : Date.now() + waitTimeout * 1000;
    for (;;) {
      const job = await this.getJob(kind, jobId);
      const status = job.status;
      if (status === "completed") return job;
      if (TERMINAL_JOB_STATUSES.has(status)) {
        throw new PlineJobError(`${kind} job ${jobId} ${status}: ${job.error || "no detail"}`, job);
      }
      if (deadline !== null && Date.now() >= deadline) {
        throw new PlineJobError(
          `${kind} job ${jobId} still ${status} after ${waitTimeout}s; ` +
            "it keeps running server-side and can be fetched later by id",
          job,
        );
      }
      await sleep(pollInterval);
    }
  }

  // -------------------------------------------------------------- convenience
  /** Start a crawl and wait for it to complete; returns the final job. */
  async crawl(url: string, options: PlineOptions = {}, wait: WaitOptions = {}) {
    const started = await this.startCrawl(url, options);
    return this.waitForJob("crawl", started.id, wait);
  }

  /** Start a batch scrape and wait for it to complete; returns the final job. */
  async batchScrape(urls: string[], options: PlineOptions = {}, wait: WaitOptions = {}) {
    const started = await this.startBatchScrape(urls, options);
    return this.waitForJob("batch_scrape", started.id, wait);
  }

  /**
   * Merge a completed batch job's JSONL artifacts into one row per URL. Each row has the
   * JSONL fields (index, url, success, status, finalUrl, error) plus one key per format.
   */
  async batchResults(job: PlineResponse): Promise<PlineResponse[]> {
    const rows = new Map<number, PlineResponse>();
    for (const [fmt, artifactUrl] of Object.entries(artifactUrls(job))) {
      const text = new TextDecoder().decode(await this.download(artifactUrl));
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const { output, ...item } = JSON.parse(line) as PlineResponse;
        const index = Number(item.index ?? rows.size);
        const row = rows.get(index) ?? { ...item };
        row[fmt] = output ?? null;
        rows.set(index, row);
      }
    }
    return [...rows.keys()].sort((a, b) => a - b).map((i) => rows.get(i)!);
  }

  /** Read one format's crawl ZIP into one {url, file, content, metadata} per page. */
  async crawlResults(job: PlineResponse, fmt = "markdown"): Promise<CrawlPage[]> {
    const urls = artifactUrls(job);
    const artifact = urls[fmt];
    if (!artifact) {
      throw new PlineError(
        `crawl job has no '${fmt}' artifact; available: ${JSON.stringify(Object.keys(urls).sort())}`,
      );
    }
    const files = unzipSync(await this.download(artifact));
    const decoder = new TextDecoder();
    const manifestBytes = files["manifest.json"];
    const manifest: unknown = manifestBytes ? JSON.parse(decoder.decode(manifestBytes)) : {};
    const byFile = manifestByFile(manifest);
    return Object.keys(files)
      .filter((name) => name !== "manifest.json" && !name.endsWith("/"))
      .sort()
      .map((name) => {
        const metadata = { ...(byFile[name] ?? {}) };
        return {
          url: first(metadata, "url", "source_url", "sourceUrl", "final_url", "finalUrl") ?? null,
          file: name,
          content: decoder.decode(files[name]),
          metadata,
        };
      });
  }
}

// ------------------------------------------------------------------ helpers
/**
 * Return {format: presignedUrl} for a finished crawl / batch job. The reference documents
 * `s3PresignedUrls`; the live API (Dec 2026) returns the same mapping under `links`.
 */
export function artifactUrls(job: PlineResponse): Record<string, string> {
  for (const key of ["s3PresignedUrls", "links"]) {
    const value = job[key];
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => Boolean(v))
          .map(([k, v]) => [k, String(v)]),
      );
    }
  }
  return {};
}

function jobPath(kind: JobKind, jobId: string): string {
  if (!(kind in JOB_PATHS)) {
    throw new Error(`unknown job kind ${JSON.stringify(kind)}; use 'crawl' or 'batch_scrape'`);
  }
  const id = String(jobId).trim();
  if (!UUID_RE.test(id)) throw new Error(`job id must be a UUID, got ${JSON.stringify(jobId)}`);
  return `${JOB_PATHS[kind]}/${id.toLowerCase()}`;
}

function errorDetail(payload: unknown): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const p = payload as Record<string, unknown>;
    if (p.message) return `${p.code || "ERROR"}: ${p.message}`;
    if (p.detail !== undefined && p.detail !== null) {
      return typeof p.detail === "string" ? p.detail : JSON.stringify(p.detail);
    }
  }
  if (!payload) return "no detail";
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

/** Seconds to wait before retrying a 429/503. */
function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null && retryAfter.trim() !== "") {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0), 30);
  }
  return Math.min(2 ** attempt, 30);
}

function first(mapping: Record<string, any>, ...keys: string[]): any {
  for (const key of keys) if (mapping[key]) return mapping[key];
  return undefined;
}

/** Normalise manifest.json into {fileName: entry}. Live shape: {"pages": [{file, url, ...}]}. */
function manifestByFile(manifest: unknown): Record<string, Record<string, any>> {
  let entries: unknown = manifest;
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    for (const key of ["files", "pages", "entries", "items"]) {
      const value = (manifest as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        entries = value;
        break;
      }
    }
  }
  const result: Record<string, Record<string, any>> = {};
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (entry && typeof entry === "object") {
        const name = first(entry, "file", "path", "filename", "name");
        if (name) result[String(name)] = entry;
      }
    }
  } else if (entries && typeof entries === "object") {
    for (const [name, entry] of Object.entries(entries)) {
      if (entry && typeof entry === "object") result[name] = entry as Record<string, any>;
      else if (typeof entry === "string") result[name] = { url: entry };
    }
  }
  return result;
}

function env(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    name
  ];
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(seconds, 0) * 1000));
}

/** Error text, with the underlying network code (ETIMEDOUT, ECONNREFUSED, ...) when there is one. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${error.message} (${code})` : error.message;
}
