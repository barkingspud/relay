// A small JSON cache over the Workers Cache API. In tests (no `caches`), it simply runs the work.
// It keeps a busy page from repeating discovery for every search, which also keeps a search
// under the Workers limit on outbound requests.

const ORIGIN = "https://cache.relay.internal";

function store(): Cache | null {
  const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
  return c?.default ?? null;
}

export async function cachedJson<T>(key: string, ttlSeconds: number, make: () => Promise<{ value: T; keep: boolean }>): Promise<{ value: T; cached: boolean }> {
  const cache = store();
  const req = new Request(`${ORIGIN}/${encodeURIComponent(key)}`);
  if (cache) {
    try {
      const hit = await cache.match(req);
      if (hit) return { value: (await hit.json()) as T, cached: true };
    } catch {
      /* fall through to a fresh fetch */
    }
  }
  const { value, keep } = await make();
  if (cache && keep) {
    try {
      await cache.put(req, new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttlSeconds}` } }));
    } catch {
      /* caching is best effort */
    }
  }
  return { value, cached: false };
}
