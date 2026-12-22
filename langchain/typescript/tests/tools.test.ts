import { ToolMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PlineAPIError,
  PlineBatchScrape,
  PlineClient,
  PlineCrawl,
  PlineJobError,
  PlineMap,
  PlineScrape,
  PlineSearch,
} from '../src/index.js';
import { BASE, JOB_ID, json, mockFetch } from './helpers.js';

beforeEach(() => {
  vi.stubEnv('PLINE_API_KEY', 'test-key');
  vi.stubEnv('PLINE_BASE_URL', BASE);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function withFetch(routes: Parameters<typeof mockFetch>[0]) {
  const mock = mockFetch(routes);
  return { client: new PlineClient({ fetch: mock.fetch }), calls: mock.calls };
}

const TOOLS = [PlineScrape, PlineBatchScrape, PlineCrawl, PlineMap, PlineSearch];

describe('tool definitions', () => {
  it.each(TOOLS.map((T) => [T.lc_name(), T] as const))(
    '%s converts to a function-calling schema',
    (_n, T) => {
      const tool = new T();
      const schema = convertToOpenAITool(tool);
      expect(schema.function.name).toBe(tool.name);
      expect(schema.function.description).toBeTruthy();
      expect(
        Object.keys((schema.function.parameters as { properties: object }).properties).length,
      ).toBeGreaterThan(0);
    },
  );

  it('uses the same names and arguments as the Python tools', () => {
    const args = (T: (typeof TOOLS)[number]) =>
      Object.keys(
        (convertToOpenAITool(new T()).function.parameters as { properties: object }).properties,
      );
    expect(TOOLS.map((T) => new T().name)).toEqual([
      'pline_scrape',
      'pline_batch_scrape',
      'pline_crawl',
      'pline_map',
      'pline_search',
    ]);
    expect(args(PlineScrape)).toEqual(['url', 'js_render', 'only_main_content', 'geolocation']);
    expect(args(PlineBatchScrape)).toEqual(['urls', 'js_render', 'only_main_content']);
    expect(args(PlineCrawl)).toEqual(['url', 'limit', 'include_paths', 'exclude_paths']);
    expect(args(PlineMap)).toEqual(['url', 'limit']);
    expect(args(PlineSearch)).toEqual(['query', 'num_results', 'country', 'language', 'tbs']);
  });
});

describe('PlineScrape', () => {
  it('returns the page as JSON and forwards options', async () => {
    const { client, calls } = withFetch({
      [`POST ${BASE}/scrape`]: json({
        status: 200,
        final_url: 'https://example.com/',
        data: { markdown: '# Hi' },
      }),
    });
    const result = await new PlineScrape({ client }).invoke({
      url: 'https://example.com',
      js_render: true,
    });
    expect(calls[0]!.body.js_render).toBe(true);
    expect(JSON.parse(result)).toEqual({
      url: 'https://example.com',
      final_url: 'https://example.com/',
      status: 200,
      content: '# Hi',
    });
  });

  it('returns a ToolMessage when invoked with a tool call', async () => {
    const { client } = withFetch({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: '# Hi' } }),
    });
    const message = await new PlineScrape({ client }).invoke({
      name: 'pline_scrape',
      args: { url: 'https://example.com' },
      id: 'call_1',
      type: 'tool_call',
    });
    expect(message).toBeInstanceOf(ToolMessage);
    expect(JSON.parse(message.content as string).content).toBe('# Hi');
  });

  it('applies tool-level params to every call', async () => {
    const { client, calls } = withFetch({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: 'x' } }),
    });
    await new PlineScrape({ client, params: { proxy_strategy: 'basic' } }).invoke({
      url: 'https://a.com',
    });
    expect(calls[0]!.body.proxy_strategy).toBe('basic');
  });

  it('truncates long pages and says so', async () => {
    const { client } = withFetch({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: 'a'.repeat(50) } }),
    });
    const result = JSON.parse(
      await new PlineScrape({ client, maxChars: 10 }).invoke({ url: 'https://a.com' }),
    );
    expect(result).toMatchObject({ content: 'a'.repeat(10), truncated: true, total_chars: 50 });
  });

  it("uses its own apiKey, not the environment's", async () => {
    const mock = mockFetch({
      [`POST ${BASE}/scrape`]: json({ status: 200, data: { markdown: 'x' } }),
    });
    vi.stubGlobal('fetch', mock.fetch);
    await new PlineScrape({ apiKey: 'tool-key' }).invoke({ url: 'https://a.com' });
    expect(mock.calls[0]!.headers.get('x-api-key')).toBe('tool-key');
  });

  it("throws pline errors for the agent's ToolNode to report", async () => {
    const { client } = withFetch({
      [`POST ${BASE}/scrape`]: json(
        { code: 'API_KEY_NOT_AUTHORIZED', message: 'The API key is not authorized.' },
        403,
      ),
    });
    const error = await new PlineScrape({ client })
      .invoke({ url: 'https://a.com' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(PlineAPIError);
    expect(error.message).toContain('API_KEY_NOT_AUTHORIZED');
  });
});

describe('job tools', () => {
  it('PlineCrawl maps arguments to API fields and surfaces job failures', async () => {
    const { client, calls } = withFetch({
      [`POST ${BASE}/crawl`]: json({ success: true, id: JOB_ID }, 202),
      [`GET ${BASE}/crawl/${JOB_ID}`]: json({ id: JOB_ID, status: 'failed', error: 'stop here' }),
    });
    const error = await new PlineCrawl({ client, pollInterval: 0 })
      .invoke({ url: 'https://ex.com', limit: 3, include_paths: ['^/blog/'] })
      .catch((e) => e);
    expect(calls[0]!.body).toEqual({ url: 'https://ex.com', limit: 3, includePaths: ['^/blog/'] });
    expect(error).toBeInstanceOf(PlineJobError);
    expect(error.message).toContain('stop here');
  });

  it('PlineCrawl defaults limit to 10', async () => {
    const { client, calls } = withFetch({
      [`POST ${BASE}/crawl`]: json({ success: true, id: JOB_ID }, 202),
      [`GET ${BASE}/crawl/${JOB_ID}`]: json({ id: JOB_ID, status: 'failed' }),
    });
    await new PlineCrawl({ client, pollInterval: 0 })
      .invoke({ url: 'https://ex.com' })
      .catch(() => {});
    expect(calls[0]!.body.limit).toBe(10);
  });

  it('PlineBatchScrape rejects an empty URL list before calling pline.ai', async () => {
    const { client, calls } = withFetch({});
    await expect(new PlineBatchScrape({ client }).invoke({ urls: [] })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('PlineMap and PlineSearch', () => {
  it('map returns link metadata', async () => {
    const { client } = withFetch({
      [`POST ${BASE}/map`]: json({
        links: [{ url: 'https://ex.com/deals', title: 'Deals', type: 'product-list' }],
      }),
    });
    const result = JSON.parse(await new PlineMap({ client }).invoke({ url: 'https://ex.com' }));
    expect(result).toEqual([{ url: 'https://ex.com/deals', title: 'Deals', type: 'product-list' }]);
  });

  it('search defaults to fast mode and returns results', async () => {
    const { client, calls } = withFetch({
      [`GET ${BASE}/serp`]: json({
        organic: [
          { position: 1, title: 'T', link: 'https://t.com', snippet: 'S', domain: 't.com' },
        ],
      }),
    });
    const result = JSON.parse(
      await new PlineSearch({ client }).invoke({ query: 'q', num_results: 3 }),
    );
    const params = calls[0]!.url.searchParams;
    expect(params.get('mode')).toBe('fast');
    expect(params.get('num_results')).toBe('3');
    expect(result).toEqual([
      { url: 'https://t.com', title: 'T', snippet: 'S', domain: 't.com', position: 1 },
    ]);
  });
});
