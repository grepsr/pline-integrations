import { Document } from '@llamaindex/core/schema';
import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PlineClient, PlineError, PlineReader } from '../src/index.js';
import { BASE, JOB_ID, json, mockFetch, text } from './helpers.js';

beforeEach(() => {
  vi.stubEnv('PLINE_API_KEY', 'test-key');
  vi.stubEnv('PLINE_BASE_URL', BASE);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

function reader(routes: Parameters<typeof mockFetch>[0], options = {}) {
  const mock = mockFetch(routes);
  return {
    reader: new PlineReader({
      client: new PlineClient({ fetch: mock.fetch }),
      pollInterval: 0,
      ...options,
    }),
    calls: mock.calls,
  };
}

const SCRAPE_OK = {
  request_id: 'req_1',
  session_id: 's1',
  site_tier: 'basic',
  final_url: 'https://example.com/',
  status: 200,
  meta_data: { credits_used: 1 },
  data: { markdown: '# Hello' },
};

describe('input validation', () => {
  it('requires exactly one of url, urls or query', async () => {
    const { reader: r } = reader({});
    await expect(r.loadData({})).rejects.toThrow(/Exactly one/);
    await expect(r.loadData({ url: 'https://a', query: 'q' })).rejects.toThrow(/Exactly one/);
    await expect(r.loadData({ query: 'q' })).rejects.toThrow(/not query/);
  });

  it('uses the input option when loadData() gets no argument (IngestionPipeline)', async () => {
    const { reader: r, calls } = reader(
      { [`POST ${BASE}/scrape`]: json(SCRAPE_OK) },
      { input: { url: 'https://configured.com' } },
    );
    const docs = await r.loadData();
    expect(calls[0]!.body.url).toBe('https://configured.com');
    expect(docs[0]!.id_).toBe('https://configured.com');
    // An explicit argument still wins.
    await r.loadData({ url: 'https://explicit.com' });
    expect(calls[1]!.body.url).toBe('https://explicit.com');
  });

  it('treats a string as the URL outside search mode', async () => {
    const { reader: r, calls } = reader({ [`POST ${BASE}/scrape`]: json(SCRAPE_OK) });
    const docs = await r.loadData('https://example.com');
    expect(calls[0]!.body.url).toBe('https://example.com');
    expect(docs[0]!.id_).toBe('https://example.com');
  });

  it('treats a string as the query in search mode', async () => {
    const { reader: r, calls } = reader(
      { [`GET ${BASE}/serp`]: json({ organic: [] }) },
      { mode: 'search' },
    );
    await r.loadData('best pizza');
    expect(calls[0]!.url.searchParams.get('query')).toBe('best pizza');
    // { url } still means a URL, so it is rejected in search mode as before.
    await expect(r.loadData({ url: 'best pizza' })).rejects.toThrow(/requires query/);
  });

  it('lets a string argument override the input option', async () => {
    const { reader: r, calls } = reader(
      { [`POST ${BASE}/scrape`]: json(SCRAPE_OK) },
      { input: { url: 'https://configured.com' } },
    );
    await r.loadData('https://explicit.com');
    expect(calls[0]!.body.url).toBe('https://explicit.com');
  });

  it('rejects unknown modes', () => {
    expect(() => new PlineReader({ mode: 'extract' as never })).toThrow(/Unknown mode/);
  });
});

describe('scrape mode', () => {
  it('returns a markdown Document keyed by URL', async () => {
    const { reader: r, calls } = reader({ [`POST ${BASE}/scrape`]: json(SCRAPE_OK) });
    const docs = await r.loadData({ url: 'https://example.com' });
    expect(calls[0]!.body.output).toEqual(['markdown']);
    expect(docs).toHaveLength(1);
    const doc = docs[0]!;
    expect(doc).toBeInstanceOf(Document);
    expect(doc.text).toBe('# Hello');
    expect(doc.id_).toBe('https://example.com');
    expect(doc.metadata).toMatchObject({
      source: 'pline',
      mode: 'scrape',
      url: 'https://example.com',
    });
    expect(doc.metadata).not.toHaveProperty('credits_used');
    expect(doc.metadata).not.toHaveProperty('request_id');
    expect(doc.excludedEmbedMetadataKeys).toContain('status');
  });

  it('lets params override the default output', async () => {
    const { reader: r, calls } = reader(
      { [`POST ${BASE}/scrape`]: json({ status: 200, data: { clean_html: '<p>x</p>' } }) },
      { params: { output: ['clean_html'] } },
    );
    const docs = await r.loadData({ url: 'https://a.com' });
    expect(calls[0]!.body.output).toEqual(['clean_html']);
    expect(docs[0]!.text).toBe('<p>x</p>');
  });

  it('raises when the target page is blocked', async () => {
    const { reader: r } = reader({ [`POST ${BASE}/scrape`]: json({ status: 403, data: {} }) });
    await expect(r.loadData({ url: 'https://a.com' })).rejects.toThrow(PlineError);
  });

  it('scrapes each of urls in turn', async () => {
    const { reader: r, calls } = reader({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: 'x' } }),
    });
    const docs = await r.loadData({ urls: ['https://a.com', 'https://b.com'] });
    expect(docs).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it('gives the same page the same id and hash on every load', async () => {
    const { reader: r } = reader({
      [`POST ${BASE}/scrape`]: [
        json(SCRAPE_OK),
        json({ ...SCRAPE_OK, request_id: 'req_2', session_id: 's2' }),
      ],
    });
    const [first] = await r.loadData({ url: 'https://a.com' });
    const [second] = await r.loadData({ url: 'https://a.com' });
    expect(first!.id_).toBe(second!.id_);
    expect(first!.hash).toBe(second!.hash);
  });

  it('keeps per-request metadata when asked, hidden from embeddings and the LLM', async () => {
    const { reader: r } = reader(
      { [`POST ${BASE}/scrape`]: json(SCRAPE_OK) },
      { includeRequestMetadata: true },
    );
    const [doc] = await r.loadData({ url: 'https://a.com' });
    expect(doc!.metadata).toMatchObject({ request_id: 'req_1', credits_used: 1 });
    expect(doc!.excludedEmbedMetadataKeys).toContain('request_id');
    expect(doc!.excludedLlmMetadataKeys).toContain('request_id');
  });
});

describe('batch_scrape mode', () => {
  it('skips failed items and target 404s', async () => {
    const lines = [
      { index: 0, url: 'https://a', success: true, status: 200, output: '# A' },
      { index: 1, url: 'https://b', success: false, error: 'blocked' },
      { index: 2, url: 'https://c', success: true, status: 404, output: '# Not Found' },
    ];
    const { reader: r } = reader(
      {
        [`POST ${BASE}/batch/scrape`]: json({ success: true, id: JOB_ID }, 202),
        [`GET ${BASE}/batch/scrape/${JOB_ID}`]: json({
          id: JOB_ID,
          status: 'completed',
          links: { markdown: 'https://s3.test/b.jsonl' },
        }),
        [`GET https://s3.test/b.jsonl`]: text(lines.map((l) => JSON.stringify(l)).join('\n')),
      },
      { mode: 'batch_scrape' },
    );
    const docs = await r.loadData({ urls: ['https://a', 'https://b', 'https://c'] });
    expect(docs.map((d) => d.text)).toEqual(['# A']);
    expect(docs[0]!.id_).toBe('https://a');
    expect(docs[0]!.metadata).not.toHaveProperty('job_id');
  });
});

describe('crawl mode', () => {
  // Shape of manifest.json as returned by the live API (Dec 2026).
  const LIVE_MANIFEST = {
    jobId: JOB_ID,
    status: 'completed',
    pages: [
      {
        file: 'page_0/000000-a.md',
        url: 'https://ex.com/a',
        sequence: 0,
        metadata: { title: 'A', statusCode: 200, language: 'en', description: null },
      },
      {
        file: 'page_1/000001-b.md',
        url: 'https://ex.com/missing',
        sequence: 1,
        metadata: { title: 'Not Found', statusCode: 404 },
      },
    ],
    errors: [],
  };

  it('loads pages from the crawl ZIP and skips error pages', async () => {
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(LIVE_MANIFEST)),
      'page_0/000000-a.md': strToU8('# A'),
      'page_1/000001-b.md': strToU8('# Not Found'),
    });
    const { reader: r, calls } = reader(
      {
        [`POST ${BASE}/crawl`]: json({ success: true, id: JOB_ID }, 202),
        [`GET ${BASE}/crawl/${JOB_ID}`]: json({
          id: JOB_ID,
          status: 'completed',
          links: { markdown: 'https://s3.test/c.zip' },
        }),
        [`GET https://s3.test/c.zip`]: () => text(zip),
      },
      { mode: 'crawl', params: { limit: 5, includePaths: ['/a'] } },
    );
    const docs = await r.loadData({ url: 'https://ex.com' });
    expect(calls[0]!.body).toEqual({ url: 'https://ex.com', limit: 5, includePaths: ['/a'] });
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toBe('# A');
    expect(docs[0]!.metadata).toMatchObject({
      url: 'https://ex.com/a',
      title: 'A',
      status: 200,
      language: 'en',
    });
  });
});

describe('map mode', () => {
  it('returns one Document per discovered URL with a prefixed id', async () => {
    const { reader: r } = reader(
      {
        [`POST ${BASE}/map`]: json({
          success: true,
          links: [{ url: 'https://ex.com/deals', title: 'Deals', type: 'product-list' }],
        }),
      },
      { mode: 'map' },
    );
    const [doc] = await r.loadData({ url: 'https://ex.com' });
    expect(doc!.metadata).toMatchObject({ url: 'https://ex.com/deals', type: 'product-list' });
    expect(doc!.text).toContain('Deals');
    expect(doc!.id_).toBe('pline-map:https://ex.com/deals');
  });
});

describe('search mode', () => {
  it('returns one Document per organic result', async () => {
    const { reader: r } = reader(
      {
        [`GET ${BASE}/serp`]: json({
          organic: [
            {
              position: 1,
              title: 'Best pizza',
              link: 'https://pizza.com',
              snippet: 'Hot and fresh',
              domain: 'pizza.com',
            },
          ],
        }),
      },
      { mode: 'search', params: { mode: 'fast' } },
    );
    const [doc] = await r.loadData({ query: 'pizza' });
    expect(doc!.text).toBe('Best pizza\n\nHot and fresh');
    expect(doc!.metadata).toMatchObject({ url: 'https://pizza.com', query: 'pizza' });
    expect(doc!.id_).toBe('pline-search:https://pizza.com');
  });
});
