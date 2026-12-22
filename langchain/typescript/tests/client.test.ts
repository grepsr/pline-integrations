import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PlineAPIError,
  PlineClient,
  PlineError,
  PlineJobError,
  USER_AGENT,
  artifactUrls,
} from '../src/index.js';
import { BASE, JOB_ID, json, mockFetch, text } from './helpers.js';

beforeEach(() => {
  vi.stubEnv('PLINE_API_KEY', 'test-key');
  vi.stubEnv('PLINE_BASE_URL', BASE);
});

describe('configuration', () => {
  it('requires an API key', () => {
    vi.stubEnv('PLINE_API_KEY', '');
    expect(() => new PlineClient()).toThrow(/PLINE_API_KEY/);
  });

  it('lets apiKey in code override the environment', async () => {
    const { fetch, calls } = mockFetch({ [`POST ${BASE}/scrape`]: json({ data: {} }) });
    await new PlineClient({ apiKey: 'from-code', fetch }).scrape('https://a.com');
    expect(calls[0]!.headers.get('x-api-key')).toBe('from-code');
  });

  it('defaults the base URL to the public API', () => {
    vi.stubEnv('PLINE_BASE_URL', '');
    expect(new PlineClient().baseUrl).toBe('https://apix.pline.ai/v1');
  });
});

describe('requests', () => {
  it('sends the key, client identifier and body for a successful scrape', async () => {
    const { fetch, calls } = mockFetch({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: '# Hi' } }),
    });
    const response = await new PlineClient({ fetch }).scrape('https://example.com', {
      output: ['markdown'],
      js_render: true,
    });
    expect(response.data.markdown).toBe('# Hi');
    const request = calls[0]!;
    expect(request.headers.get('x-api-key')).toBe('test-key');
    expect(request.headers.get('user-agent')).toBe(USER_AGENT);
    expect(request.body).toEqual({
      url: 'https://example.com',
      output: ['markdown'],
      js_render: true,
    });
  });

  it('encodes search options as query parameters', async () => {
    const { fetch, calls } = mockFetch({ [`GET ${BASE}/serp`]: json({ organic: [] }) });
    await new PlineClient({ fetch }).search('pizza', {
      num_results: 5,
      only_main_content: false,
      output: ['html', 'links'],
    });
    const params = calls[0]!.url.searchParams;
    expect(params.get('query')).toBe('pizza');
    expect(params.get('num_results')).toBe('5');
    expect(params.get('only_main_content')).toBe('false');
    expect(params.get('output')).toBe('html,links');
  });

  it('refuses job ids that are not UUIDs', () => {
    expect(() => new PlineClient({ fetch: mockFetch({}).fetch }).getJob('crawl', '../etc')).toThrow(
      /UUID/,
    );
  });
});

describe('errors', () => {
  it("surfaces an auth failure with pline's own message", async () => {
    const { fetch } = mockFetch({
      [`POST ${BASE}/scrape`]: json(
        {
          code: 'API_KEY_NOT_AUTHORIZED',
          message: 'The API key is not authorized. Check your API key and workspace status.',
        },
        403,
      ),
    });
    const error = await new PlineClient({ fetch }).scrape('https://a.com').catch((e) => e);
    expect(error).toBeInstanceOf(PlineAPIError);
    expect(error.statusCode).toBe(403);
    expect(error.message).toContain('API_KEY_NOT_AUTHORIZED');
  });

  it('surfaces validation errors from {detail}', async () => {
    const { fetch } = mockFetch({
      [`POST ${BASE}/scrape`]: json({ detail: 'output: unknown format' }, 422, {
        'x-request-id': 'r1',
      }),
    });
    const error = await new PlineClient({ fetch }).scrape('https://a.com').catch((e) => e);
    expect(error).toBeInstanceOf(PlineAPIError);
    expect(error.detail).toBe('output: unknown format');
    expect(error.requestId).toBe('r1');
  });

  it('retries a 429 and then succeeds', async () => {
    const { fetch, calls } = mockFetch({
      [`POST ${BASE}/scrape`]: [
        json({ detail: 'busy' }, 429, { 'retry-after': '0' }),
        json({ data: { markdown: 'ok' } }),
      ],
    });
    const response = await new PlineClient({ fetch }).scrape('https://a.com');
    expect(response.data.markdown).toBe('ok');
    expect(calls).toHaveLength(2);
  });

  it('raises the rate limit once retries are used up', async () => {
    const { fetch, calls } = mockFetch({
      [`POST ${BASE}/scrape`]: json({ detail: 'rate limit exceeded' }, 429, { 'retry-after': '0' }),
    });
    const error = await new PlineClient({ fetch, maxRetries: 2 })
      .scrape('https://a.com')
      .catch((e) => e);
    expect(error).toBeInstanceOf(PlineAPIError);
    expect(error.statusCode).toBe(429);
    expect(error.message).toContain('rate limit exceeded');
    expect(calls).toHaveLength(3);
  });

  it('wraps network failures in PlineError', async () => {
    const { fetch } = mockFetch({ [`POST ${BASE}/scrape`]: new TypeError('fetch failed') });
    const error = await new PlineClient({ fetch }).scrape('https://a.com').catch((e) => e);
    expect(error).toBeInstanceOf(PlineError);
    expect(error.message).toContain('fetch failed');
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it('wraps failed artifact downloads in PlineError', async () => {
    const { fetch } = mockFetch({ [`GET https://s3.test/x`]: text('expired', 403) });
    await expect(new PlineClient({ fetch }).download('https://s3.test/x')).rejects.toThrow(
      /HTTP 403/,
    );
  });
});

describe('jobs', () => {
  it('polls until the job completes', async () => {
    const { fetch } = mockFetch({
      [`GET ${BASE}/crawl/${JOB_ID}`]: [
        json({ id: JOB_ID, status: 'scraping' }),
        json({ id: JOB_ID, status: 'completed' }),
      ],
    });
    const job = await new PlineClient({ fetch }).waitForJob('crawl', JOB_ID, { pollInterval: 0 });
    expect(job.status).toBe('completed');
  });

  it('raises PlineJobError when a job fails', async () => {
    const { fetch } = mockFetch({
      [`GET ${BASE}/batch/scrape/${JOB_ID}`]: json({ id: JOB_ID, status: 'failed', error: 'boom' }),
    });
    const error = await new PlineClient({ fetch })
      .waitForJob('batch_scrape', JOB_ID)
      .catch((e) => e);
    expect(error).toBeInstanceOf(PlineJobError);
    expect(error.message).toContain('boom');
    expect(error.job.id).toBe(JOB_ID);
  });

  it('raises PlineJobError when the wait times out', async () => {
    const { fetch } = mockFetch({
      [`GET ${BASE}/crawl/${JOB_ID}`]: json({ id: JOB_ID, status: 'scraping' }),
    });
    const error = await new PlineClient({ fetch })
      .waitForJob('crawl', JOB_ID, { pollInterval: 0, waitTimeout: 0 })
      .catch((e) => e);
    expect(error).toBeInstanceOf(PlineJobError);
    expect(error.message).toContain('keeps running server-side');
  });

  it('merges batch JSONL artifacts by index', async () => {
    const md = [
      { index: 1, url: 'https://b', success: true, output: '# B' },
      { index: 0, url: 'https://a', success: true, output: '# A' },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    const links = JSON.stringify({ index: 0, url: 'https://a', success: true, output: ['x'] });
    const { fetch } = mockFetch({
      [`GET https://s3.test/md.jsonl`]: text(md),
      [`GET https://s3.test/links.jsonl`]: text(links),
    });
    const rows = await new PlineClient({ fetch }).batchResults({
      links: { markdown: 'https://s3.test/md.jsonl', links: 'https://s3.test/links.jsonl' },
    });
    expect(rows.map((r) => r.url)).toEqual(['https://a', 'https://b']);
    expect(rows[0]).toMatchObject({ markdown: '# A', links: ['x'] });
  });

  it('does not send the API key to artifact storage', async () => {
    const { fetch, calls } = mockFetch({ [`GET https://s3.test/x`]: text('ok') });
    await new PlineClient({ fetch }).download('https://s3.test/x');
    expect(calls[0]!.headers.get('x-api-key')).toBeNull();
  });

  it.each([
    ['live layout', { pages: [{ file: 'page_0/1-a.md', url: 'https://ex.com/a' }] }],
    ['list', [{ file: 'page_0/1-a.md', url: 'https://ex.com/a' }]],
    ['keyed by file', { 'page_0/1-a.md': { url: 'https://ex.com/a' } }],
    ['file to url', { 'page_0/1-a.md': 'https://ex.com/a' }],
  ])('reads crawl ZIP pages with a manifest (%s)', async (_label, manifest) => {
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'page_0/1-a.md': strToU8('# Page A'),
    });
    const { fetch } = mockFetch({ [`GET https://s3.test/crawl.zip`]: () => text(zip) });
    const pages = await new PlineClient({ fetch }).crawlResults({
      links: { markdown: 'https://s3.test/crawl.zip' },
    });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({
      url: 'https://ex.com/a',
      file: 'page_0/1-a.md',
      content: '# Page A',
    });
  });

  it('accepts artifact URLs under the documented and the live key', () => {
    expect(artifactUrls({ s3PresignedUrls: { markdown: 'u1' } })).toEqual({ markdown: 'u1' });
    expect(artifactUrls({ links: { markdown: 'u2' } })).toEqual({ markdown: 'u2' });
    expect(artifactUrls({ status: 'completed' })).toEqual({});
  });
});

describe('client identifier', () => {
  it('identifies as langchain-pline-ts', async () => {
    const { fetch, calls } = mockFetch({ [`POST ${BASE}/scrape`]: json({ data: {} }) });
    await new PlineClient({ fetch }).scrape('https://a.com');
    expect(calls[0]!.headers.get('user-agent')).toBe('langchain-pline-ts');
  });
});
