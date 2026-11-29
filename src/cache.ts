// A small JSON cache over the Workers Cache API. In tests (no `caches`), reads miss and writes do nothing.
// Each read or write is one Cache API call, and those count toward the Workers limit on
// outbound requests per invocation, so callers keep one entry per job rather than one per item.

const ORIGIN = "https://cache.relay.internal";

function store(): Cache | null {
  const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
  return c?.default ?? null;
}

const req = (key: string) => new Request(`${ORIGIN}/${encodeURIComponent(key)}`);

/** True when a real cache is present, so a read or write costs one request. */
export function hasCache(): boolean {
  return store() !== null;
}

export async function getJson<T>(key: string): Promise<T | null> {
  const cache = store();
  if (!cache) return null;
  try {
    const hit = await cache.match(req(key));
    return hit ? ((await hit.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function putJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    await cache.put(req(key), new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttlSeconds}` } }));
  } catch {
    /* caching is best effort */
  }
}
