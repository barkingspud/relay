import { inspect } from "./inspect";
import { Invocation } from "./limits";
import { normalizeHost } from "./net";
import { PAGE_HTML } from "./page";
import { runSample, SAMPLE_DOMAINS } from "./sample";
import { canonicalStores, platformProfile, searchStores } from "./search";

export interface Env {
  /** Optional: Relay's own Discogs application consumer key and secret, for release matching. */
  DISCOGS_CONSUMER_KEY?: string;
  DISCOGS_CONSUMER_SECRET?: string;
}

const MAX_STORES = 12;

const CACHE_SECONDS = 300;
/**
 * Namespace for the shared response cache. Keys are built from the effective inputs only, under a
 * synthetic origin, so responses cached by earlier versions (keyed by the raw request URL) are never
 * looked up again.
 */
const CACHE_ORIGIN = "https://response-cache.relay.internal/v3";
/** Routes that start outbound work. HEAD on them is refused rather than doing that work. */
const WORK_ROUTES = new Set(["/api/inspect", "/api/search", "/api/sample"]);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const head = request.method === "HEAD";
    if (request.method !== "GET" && !head) return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
    if (head && WORK_ROUTES.has(url.pathname)) return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });

    if (url.pathname === "/") {
      return new Response(PAGE_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data: https:; base-uri 'none'; form-action 'self'",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    }

    if (url.pathname === "/api/inspect") {
      const fallback04 = url.searchParams.get("fallback") === "0.4";
      const norm = normalizeHost(url.searchParams.get("domain") ?? "");
      const inv = new Invocation();
      // Invalid input does no outbound work, so it isn't cached either.
      if ("error" in norm) return json(await inspect(url.searchParams.get("domain") ?? "", fetch, new Date(), { fallback04, invocation: inv }), 200, { "cache-control": "no-store" });
      const key = cacheKey(url, "inspect", { domain: norm.host, fallback: fallback04 ? "0.4" : "" });
      return cached(key, inv, ctx, async () => json(await inspect(norm.host, fetch, new Date(), { fallback04, invocation: inv })));
    }

    if (url.pathname === "/api/sample") {
      const inv = new Invocation();
      return cached(cacheKey(url, "sample", {}), inv, ctx, async () => json(await runSample(fetch, SAMPLE_DOMAINS, new Date(), inv)));
    }

    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
      if (!q) return json({ error: "missing_query", hint: "Try /api/search?q=Aja original US VG+ under $40" }, 400);
      const listed = (url.searchParams.get("stores") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100);
      const { stores, invalid } = listed.length ? canonicalStores(listed, MAX_STORES) : { stores: canonicalStores(SAMPLE_DOMAINS, MAX_STORES).stores, invalid: 0 };
      const inv = new Invocation();
      const key = cacheKey(url, "search", { q, stores: stores.join(","), invalid: String(invalid) });
      const discogs = env.DISCOGS_CONSUMER_KEY && env.DISCOGS_CONSUMER_SECRET ? { key: env.DISCOGS_CONSUMER_KEY, secret: env.DISCOGS_CONSUMER_SECRET } : undefined;
      return cached(key, inv, ctx, async () => {
        const r = await searchStores(q, stores, { profileUrl: `${url.origin}/ucp/profile.json`, discogs, invocation: inv });
        return json({ ...r, rejectedStores: invalid });
      });
    }

    // Relay's UCP platform profile. UCP asks a platform to name one on every request.
    if (url.pathname === "/ucp/profile.json") {
      return json(platformProfile());
    }

    if (url.pathname === "/health") return json({ ok: true });
    return json({ error: "not_found" }, 404);
  },
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${CACHE_SECONDS}`,
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

/**
 * A cache key from the route's effective inputs, in a fixed order. The host is part of it because
 * responses name this host's UCP profile. Irrelevant query parameters never reach the key.
 */
export function cacheKey(url: URL, route: string, params: Record<string, string>): Request {
  const p = new URLSearchParams();
  for (const k of Object.keys(params).sort()) p.set(k, params[k]!);
  return new Request(`${CACHE_ORIGIN}/${encodeURIComponent(url.host.toLowerCase())}/${route}?${p}`, { method: "GET" });
}

/**
 * Cache results for a few minutes, so a busy demo doesn't hammer the stores it inspects. The
 * cache read and write count against the request's budget like any other outbound operation.
 * Only complete responses are stored, so a result cut short by a limit is retried next time.
 */
async function cached(key: Request, inv: Invocation, ctx: ExecutionContext, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as unknown as { caches?: { default: Cache } }).caches?.default;
  if (cache && inv.cacheOp()) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const res = await make();
  if (cache && res.ok && inv.stoppedBy === null && inv.cacheOp()) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
