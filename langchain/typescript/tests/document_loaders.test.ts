import { BaseDocumentLoader } from '@langchain/core/document_loaders/base';
import { Document } from '@langchain/core/documents';
import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PlineClient, PlineError, PlineLoader, type PlineLoaderParams } from '../src/index.js';
import { BASE, JOB_ID, json, mockFetch, text } from './helpers.js';

beforeEach(() => {
  vi.stubEnv('PLINE_API_KEY', 'test-key');
  vi.stubEnv('PLINE_BASE_URL', BASE);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const SCRAPE_OK = {
  request_id: 'req_1',
  session_id: 's1',
  site_tier: 'basic',
  final_url: 'https://example.com/',
  status: 200,
  meta_data: { credits_used: 1 },
  data: { markdown: '# Hello' },
};

function loader(
  routes: Parameters<typeof mockFetch>[0],
  input: string | PlineLoaderParams,
  options = {},
) {
  const mock = mockFetch(routes);
  const client = new PlineClient({ fetch: mock.fetch });
  const instance =
    typeof input === 'string'
      ? new PlineLoader(input, { client, pollInterval: 0, ...options })
      : new PlineLoader({ client, pollInterval: 0, ...input });
  return { loader: instance, calls: mock.calls };
}

describe('construction', () => {
  it('is a LangChain document loader', () => {
    expect(new PlineLoader('https://a.com')).toBeInstanceOf(BaseDocumentLoader);
  });

  it.each([
    [{}, /Exactly one/],
    [{ url: 'https://a', query: 'q' }, /Exactly one/],
    [{ query: 'q' }, /not query/],
    [{ url: 'x', mode: 'search' }, /requires query/],
    [{ urls: ['https://a'], mode: 'crawl' }, /requires url/],
    [{ url: 'https://a', mode: 'extract' }, /Unknown mode/],
  ] as const)('validates input up front: %j', (params, error) => {
    expect(() => new PlineLoader(params as PlineLoaderParams)).toThrow(error);
  });
});

describe('scrape mode', () => {
  it('returns a markdown Document with source = URL', async () => {
    const { loader: l, calls } = loader(
      { [`POST ${BASE}/scrape`]: json(SCRAPE_OK) },
      'https://example.com',
    );
    const docs = await l.load();
    expect(calls[0]!.body.output).toEqual(['markdown']);
    expect(docs).toHaveLength(1);
    const doc = docs[0]!;
    expect(doc).toBeInstanceOf(Document);
    expect(doc.pageContent).toBe('# Hello');
    expect(doc.id).toBe('https://example.com');
    expect(doc.metadata).toMatchObject({
      source: 'https://example.com',
      url: 'https://example.com',
      mode: 'scrape',
    });
    expect(doc.metadata).not.toHaveProperty('credits_used');
    expect(doc.metadata).not.toHaveProperty('request_id');
  });

  it('accepts { url } the same as a string', async () => {
    const { loader: l } = loader(
      { [`POST ${BASE}/scrape`]: json(SCRAPE_OK) },
      { url: 'https://example.com' },
    );
    expect((await l.load())[0]!.id).toBe('https://example.com');
  });

  it('lets params override the default output', async () => {
    const { loader: l, calls } = loader(
      { [`POST ${BASE}/scrape`]: json({ status: 200, data: { clean_html: '<p>x</p>' } }) },
      'https://a.com',
      { params: { output: ['clean_html'] } },
    );
    const docs = await l.load();
    expect(calls[0]!.body.output).toEqual(['clean_html']);
    expect(docs[0]!.pageContent).toBe('<p>x</p>');
  });

  it('raises when the target page is blocked', async () => {
    const { loader: l } = loader(
      { [`POST ${BASE}/scrape`]: json({ status: 403, data: {} }) },
      'https://a.com',
    );
    await expect(l.load()).rejects.toThrow(PlineError);
  });

  it('scrapes each of urls in turn', async () => {
    const { loader: l, calls } = loader(
      { [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: 'x' } }) },
      { urls: ['https://a.com', 'https://b.com'] },
    );
    expect(await l.load()).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it('gives the same page the same id and metadata on every load', async () => {
    const { loader: l } = loader(
      {
        [`POST ${BASE}/scrape`]: [
          json(SCRAPE_OK),
          json({ ...SCRAPE_OK, request_id: 'req_2', session_id: 's2' }),
        ],
      },
      'https://a.com',
    );
    const [first] = await l.load();
    const [second] = await l.load();
    expect(first!.id).toBe(second!.id);
    expect(first!.metadata).toEqual(second!.metadata);
  });

  it('keeps per-request metadata when asked', async () => {
    const { loader: l } = loader({ [`POST ${BASE}/scrape`]: json(SCRAPE_OK) }, 'https://a.com', {
      includeRequestMetadata: true,
    });
    const [doc] = await l.load();
    expect(doc!.metadata).toMatchObject({ request_id: 'req_1', credits_used: 1 });
  });

  it('yields documents lazily', async () => {
    const { loader: l } = loader({ [`POST ${BASE}/scrape`]: json(SCRAPE_OK) }, 'https://a.com');
    const docs: Document[] = [];
    for await (const doc of l.lazyLoad()) docs.push(doc);
    expect(docs).toHaveLength(1);
  });
});

describe('batch_scrape mode', () => {
  it('skips failed items and target 404s', async () => {
    const lines = [
      { index: 0, url: 'https://a', success: true, status: 200, output: '# A' },
      { index: 1, url: 'https://b', success: false, error: 'blocked' },
      { index: 2, url: 'https://c', success: true, status: 404, output: '# Not Found' },
    ];
    const { loader: l } = loader(
      {
        [`POST ${BASE}/batch/scrape`]: json({ success: true, id: JOB_ID }, 202),
        [`GET ${BASE}/batch/scrape/${JOB_ID}`]: json({
          id: JOB_ID,
          status: 'completed',
          links: { markdown: 'https://s3.test/b.jsonl' },
        }),
        [`GET https://s3.test/b.jsonl`]: text(lines.map((x) => JSON.stringify(x)).join('\n')),
      },
      { urls: ['https://a', 'https://b', 'https://c'], mode: 'batch_scrape' },
    );
    const docs = await l.load();
    expect(docs.map((d) => d.pageContent)).toEqual(['# A']);
    expect(docs[0]!.id).toBe('https://a');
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
        metadata: { statusCode: 404 },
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
    const { loader: l, calls } = loader(
      {
        [`POST ${BASE}/crawl`]: json({ success: true, id: JOB_ID }, 202),
        [`GET ${BASE}/crawl/${JOB_ID}`]: json({
          id: JOB_ID,
          status: 'completed',
          links: { markdown: 'https://s3.test/c.zip' },
        }),
        [`GET https://s3.test/c.zip`]: () => text(zip),
      },
      'https://ex.com',
      { mode: 'crawl', params: { limit: 5, includePaths: ['/a'] } },
    );
    const docs = await l.load();
    expect(calls[0]!.body).toEqual({ url: 'https://ex.com', limit: 5, includePaths: ['/a'] });
    expect(docs).toHaveLength(1);
    expect(docs[0]!.pageContent).toBe('# A');
    expect(docs[0]!.metadata).toMatchObject({
      source: 'https://ex.com/a',
      title: 'A',
      status: 200,
    });
  });
});

describe('map and search modes', () => {
  it('map returns one Document per URL with a prefixed id', async () => {
    const { loader: l } = loader(
      {
        [`POST ${BASE}/map`]: json({
          links: [{ url: 'https://ex.com/deals', title: 'Deals', type: 'product-list' }],
        }),
      },
      'https://ex.com',
      { mode: 'map' },
    );
    const [doc] = await l.load();
    expect(doc!.id).toBe('pline-map:https://ex.com/deals');
    expect(doc!.metadata).toMatchObject({ source: 'https://ex.com/deals', type: 'product-list' });
  });

  it('search takes the string as the query', async () => {
    const { loader: l, calls } = loader(
      {
        [`GET ${BASE}/serp`]: json({
          organic: [
            {
              position: 1,
              title: 'Best pizza',
              link: 'https://pizza.com',
              snippet: 'Hot',
              domain: 'pizza.com',
            },
          ],
        }),
      },
      'pizza',
      { mode: 'search', params: { mode: 'fast' } },
    );
    const [doc] = await l.load();
    expect(calls[0]!.url.searchParams.get('query')).toBe('pizza');
    expect(doc!.pageContent).toBe('Best pizza\n\nHot');
    expect(doc!.id).toBe('pline-search:https://pizza.com');
    expect(doc!.metadata).toMatchObject({ source: 'https://pizza.com', query: 'pizza' });
  });
});
