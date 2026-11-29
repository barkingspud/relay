import { inspect } from "./inspect";
import { PAGE_HTML } from "./page";
import { runSample, SAMPLE_DOMAINS } from "./sample";
import { platformProfile, searchStores } from "./search";

export interface Env {
  /** Optional: Relay's own Discogs application consumer key and secret, for release matching. */
  DISCOGS_CONSUMER_KEY?: string;
  DISCOGS_CONSUMER_SECRET?: string;
}

const MAX_STORES = 12;

const CACHE_SECONDS = 300;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405);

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
      const domain = url.searchParams.get("domain") ?? "";
      const fallback04 = url.searchParams.get("fallback") === "0.4";
      return cached(request, ctx, async () => json(await inspect(domain, fetch, new Date(), { fallback04 })));
    }

    if (url.pathname === "/api/sample") {
      return cached(request, ctx, async () => json(await runSample()));
    }

    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
      if (!q) return json({ error: "missing_query", hint: "Try /api/search?q=Aja original US VG+ under $40" }, 400);
      const listed = (url.searchParams.get("stores") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const stores = (listed.length ? listed : SAMPLE_DOMAINS).slice(0, MAX_STORES);
      return cached(request, ctx, async () =>
        json(await searchStores(q, stores, { profileUrl: `${url.origin}/ucp/profile.json`, discogs: env.DISCOGS_CONSUMER_KEY && env.DISCOGS_CONSUMER_SECRET ? { key: env.DISCOGS_CONSUMER_KEY, secret: env.DISCOGS_CONSUMER_SECRET } : undefined })),
      );
    }

    // Relay's UCP platform profile. UCP asks a platform to name one on every request.
    if (url.pathname === "/ucp/profile.json") {
      return json(platformProfile());
    }

    if (url.pathname === "/health") return json({ ok: true });
    return json({ error: "not_found" }, 404);
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${CACHE_SECONDS}`,
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Cache results for a few minutes, so a busy demo doesn't hammer the stores it inspects. */
async function cached(request: Request, ctx: ExecutionContext, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as unknown as { caches?: { default: Cache } }).caches?.default;
  const key = new Request(new URL(request.url).toString(), { method: "GET" });
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const res = await make();
  if (cache && res.ok) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
