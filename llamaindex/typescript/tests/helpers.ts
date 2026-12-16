export const BASE = "https://api.test/v1";
export const JOB_ID = "11111111-2222-3333-4444-555555555555";

export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
}

type Reply = Response | (() => Response) | Error;

/**
 * A fake fetch. Routes are "METHOD url" (exact URL, query string ignored). A route given an
 * array answers with each reply in turn and then repeats the last one.
 */
export function mockFetch(routes: Record<string, Reply | Reply[]>) {
  const calls: RecordedRequest[] = [];
  const counters = new Map<string, number>();

  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, headers, body });

    const key = `${method} ${url.origin}${url.pathname}`;
    const route = routes[key];
    if (route === undefined) throw new Error(`unmocked request: ${key}`);
    const replies = Array.isArray(route) ? route : [route];
    const n = counters.get(key) ?? 0;
    counters.set(key, n + 1);
    const reply = replies[Math.min(n, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply() : reply.clone();
  }) as typeof globalThis.fetch;

  return { fetch, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function text(body: string | Uint8Array, status = 200) {
  return new Response(body as BodyInit, { status });
}
