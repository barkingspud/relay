// A small JSON cache over the Workers Cache API. In tests (no `caches`), reads miss and writes do nothing.
// Each read or write is one Cache API call, and those count toward the Workers limit on
// outbound requests per invocation, so callers keep one entry per job rather than one per item.

import { cancelBody, parseBoundedJson, readBounded } from "./limits";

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

export interface ReadOptions {
  /** Checked when the match settles: false (the request has no time left) means the entry isn't decoded. */
  live?: () => boolean;
  /** The invocation deadline, which also stops the body read. */
  deadline?: AbortSignal;
  /** Largest entry read back; a larger one is treated as a miss. */
  maxBytes?: number;
}

/** Largest entry read back when the caller sets no limit. */
const DEFAULT_MAX_BYTES = 256 * 1024;

/**
 * Read one entry. The body is read with a byte cap and the deadline, and parsed with the depth
 * limit; a match that settles after the request ran out of time is cancelled, not decoded.
 */
export async function getJson<T>(key: string, opts: ReadOptions = {}): Promise<T | null> {
  const cache = store();
  if (!cache) return null;
  try {
    const request = req(key);
    // The last check before the match starts: an expired request doesn't start one.
    if (opts.live && !opts.live()) return null;
    const hit = await cache.match(request);
    if (!hit) return null;
    if (opts.live && !opts.live()) {
      cancelBody(hit.body);
      return null;
    }
    const body = await readBounded(hit, opts.maxBytes ?? DEFAULT_MAX_BYTES, opts.deadline);
    // The deadline can pass while the body is read: then the entry isn't decoded either.
    if (!body.ok || (opts.live && !opts.live())) return null;
    const parsed = parseBoundedJson(body.text);
    return parsed.ok ? (parsed.value as T) : null;
  } catch {
    return null;
  }
}

/**
 * Write one entry. `live` is checked after the value is serialized and the request and response
 * are built, immediately before the write starts: false (the request has no time left) means the
 * write isn't started, and the prepared body is released.
 */
export async function putJson(key: string, value: unknown, ttlSeconds: number, opts: { live?: () => boolean } = {}): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    const request = req(key);
    const response = new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttlSeconds}` } });
    if (opts.live && !opts.live()) {
      cancelBody(response.body);
      return;
    }
    await cache.put(request, response);
  } catch {
    /* caching is best effort */
  }
}
