import { inspect, inspectWithRouting } from "./inspect";
import { cancelBody, Invocation, parseBoundedJson, readBounded } from "./limits";
import { normalizeHost } from "./net";
import { PAGE_HTML } from "./page";
import { hasRecognizableSecret } from "./redact";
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
 * synthetic origin, so responses cached by earlier versions (keyed by the raw request URL, or under
 * v6 and before, whose bodies predate the current output rules) are never looked up again. v7
 * isolates this producer from the previous one, whose source, retention bounds and last writes
 * aren't verified, and whose search keys didn't separate credentialed results (CD-14).
 */
const CACHE_ORIGIN = "https://response-cache.relay.internal/v7";
/** Largest cached response body Relay reads back; a larger one is treated as a miss. */
const MAX_CACHED_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Set on every response Relay stores; a cached response without it is never served. */
const COMPLETE_HEADER = "x-relay-complete";
/** Routes that start outbound work. HEAD on them is refused rather than doing that work. */
const WORK_ROUTES = new Set(["/api/inspect", "/api/search", "/api/sample"]);

export interface HandlerOptions {
  /** Makes the invocation for each request. Tests pass short deadlines or small budgets; the Worker uses the defaults. */
  invocation?: () => Invocation;
}

/** The Worker's request handler. The default export uses the default limits. */
export function createHandler(opts: HandlerOptions = {}) {
  const newInvocation = opts.invocation ?? (() => new Invocation());
  return { fetch: (request: Request, env: Env, ctx: ExecutionContext) => handle(request, env, ctx, newInvocation) };
}

export default createHandler();

async function handle(request: Request, env: Env, ctx: ExecutionContext, newInvocation: () => Invocation): Promise<Response> {
  const url = new URL(request.url);
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
  if (head && WORK_ROUTES.has(url.pathname)) return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });

  if (url.pathname === "/") {
    return new Response(PAGE_HTML, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'unsafe-inline'; font-src https://runoutlabs.ai; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data: https:; base-uri 'none'; form-action 'self'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  }

  if (url.pathname === "/api/inspect") {
    const fallback04 = url.searchParams.get("fallback") === "0.4";
    const norm = normalizeHost(url.searchParams.get("domain") ?? "");
    const inv = newInvocation();
    // Invalid input does no outbound work, so it isn't cached either.
    if ("error" in norm) return json(await inspect(url.searchParams.get("domain") ?? "", fetch, new Date(), { fallback04, invocation: inv }), 200, { "cache-control": "no-store" });
    const key = cacheKey(url, "inspect", { domain: norm.host, fallback: fallback04 ? "0.4" : "" });
    return cached("inspect", key, inv, ctx, async () => {
      const { report, cut, timedOut, failed } = await inspectWithRouting(norm.host, fetch, new Date(), { fallback04, invocation: inv });
      const coverage = inv.coverage();
      const complete = coverage.complete && !cut;
      // A discovery document that hit its own timeout (the first one, an alternate version, or the
      // UCP profile) leaves no definitive verdict: the answer is a transient error that keeps the
      // trace, and it is never cached. It isn't one of Relay's limits, so coverage is unchanged.
      const verdict = timedOut ? { verdict: "error" as const, headline: "One of this domain's discovery documents didn't answer in time, so Relay can't give a verdict yet. Try again." } : {};
      // A domain Relay couldn't process is answered, but not stored as a finished answer.
      return { body: { ...report, ...verdict, coverage: { ...coverage, complete } }, complete: complete && !timedOut && !failed };
    });
  }

  if (url.pathname === "/api/sample") {
    const inv = newInvocation();
    return cached("sample", cacheKey(url, "sample", {}), inv, ctx, async () => {
      const s = await runSample(fetch, SAMPLE_DOMAINS, new Date(), inv);
      return { body: s, complete: s.coverage.complete };
    });
  }

  if (url.pathname === "/api/search") {
    const q = (url.searchParams.get("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
    if (!q) return json({ error: "missing_query", hint: "Try /api/search?q=Aja original US VG+ under $40" }, 400);
    const listed = (url.searchParams.get("stores") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100);
    const { stores, invalid } = listed.length ? canonicalStores(listed, MAX_STORES) : { stores: canonicalStores(SAMPLE_DOMAINS, MAX_STORES).stores, invalid: 0 };
    const inv = newInvocation();
    const key = cacheKey(url, "search", { q, stores: stores.join(","), invalid: String(invalid) });
    const discogs = env.DISCOGS_CONSUMER_KEY && env.DISCOGS_CONSUMER_SECRET ? { key: env.DISCOGS_CONSUMER_KEY, secret: env.DISCOGS_CONSUMER_SECRET } : undefined;
    // A query with a recognizable credential in it is answered (with the credential redacted in
    // the response) but never used as a shared cache key or stored.
    const share = !hasRecognizableSecret(q);
    return cached("search", key, inv, ctx, async () => {
      const r = await searchStores(q, stores, { profileUrl: `${url.origin}/ucp/profile.json`, discogs, invocation: inv });
      return { body: { ...r, rejectedStores: invalid }, complete: r.coverage.complete };
    }, share);
  }

  // Relay's UCP platform profile. UCP asks a platform to name one on every request.
  if (url.pathname === "/ucp/profile.json") {
    return json(platformProfile());
  }

  if (url.pathname === "/health") return json({ ok: true });
  return json({ error: "not_found" }, 404);
}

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

type Route = "inspect" | "search" | "sample";

/**
 * Cache results for a few minutes, so a busy demo doesn't hammer the stores it inspects. The
 * cache read and write count against the request's budget like any other outbound operation, and
 * neither is waited for longer than the request has left. `make` returns the body and whether it
 * is complete; that one result decides the response's Cache-Control and whether it is stored.
 * An incomplete response is `no-store` everywhere, including shared HTTP caches.
 *
 * Counters: on a miss, the outer write is reserved (or counted as skipped) before the body is
 * finalized, so `coverage` counts every operation this request made. A hit (`x-relay-cache: hit`)
 * serves the stored body, whose `coverage` describes the run that produced it.
 *
 * A hit is served only after its stored headers, size, and body are checked (see `validHit`), and
 * it is rebuilt from the parsed body with Relay's own headers: stored headers are never replayed.
 * With `share` false, the cache isn't read or written and the response is `no-store`.
 */
async function cached(route: Route, key: Request, inv: Invocation, ctx: ExecutionContext, make: () => Promise<{ body: unknown; complete: boolean }>, share = true): Promise<Response> {
  const cache = share ? (globalThis as unknown as { caches?: { default: Cache } }).caches?.default : undefined;
  if (cache && inv.cacheOp()) {
    const match = cache.match(key);
    const read = await inv.within(match);
    // A match that settles after the deadline is never used: its body is cancelled when it arrives.
    if (!read.ok) match.then((late) => cancelBody(late?.body), () => {});
    const hit = read.ok ? read.value : undefined;
    if (hit) {
      const body = await validHit(route, hit, inv);
      if (body) return json(body, 200, { "x-relay-cache": "hit" });
    }
  }
  const { body, complete } = await make();
  // Reserve the write (or count it as skipped) before the counters are published.
  const store = !!cache && complete && inv.cacheOp();
  const res = json(withFinalCounters(body, inv), 200, { "x-relay-cache": "miss", ...(complete && share ? {} : { "cache-control": "no-store" }) });
  if (cache && store) {
    const stored = new Response(res.clone().body, res);
    stored.headers.set(COMPLETE_HEADER, "1");
    // Checked again immediately before the write starts: a deadline that passed after the write was
    // reserved means it isn't started (the reservation stays counted).
    if (inv.expired()) cancelBody(stored.body);
    else ctx.waitUntil(inv.within(cache.put(key, stored)));
  }
  return res;
}

/** The body with `coverage` counters taken after the last operation was reserved or skipped. */
function withFinalCounters(body: unknown, inv: Invocation): unknown {
  if (!isRecord(body) || !isRecord(body.coverage)) return body;
  return { ...body, coverage: { ...body.coverage, requestsUsed: inv.used, cacheOpsSkipped: inv.cacheSkipped } };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A cached response's body, when the entry is one this version stored and still holds: status 200,
 * the completion marker, the headers Relay sets with the values it sets, a body within the size
 * cap and the deadline, JSON within the depth limit, and the route's shape with complete coverage.
 * Headers the platform adds (such as `age` or `date`) are tolerated but never replayed. Anything
 * else is a miss: the stored entry isn't served, and the request does the work if it can.
 */
async function validHit(route: Route, hit: Response, inv: Invocation): Promise<unknown> {
  const h = hit.headers;
  const headersOk =
    hit.status === 200 &&
    h.get(COMPLETE_HEADER) === "1" &&
    /^application\/json(;|$)/.test(h.get("content-type") ?? "") &&
    !h.has("set-cookie") &&
    (!h.has("access-control-allow-origin") || h.get("access-control-allow-origin") === "*") &&
    (!h.has("x-relay-cache") || h.get("x-relay-cache") === "miss") &&
    (!h.has("cache-control") || /^public, max-age=\d{1,6}$/.test(h.get("cache-control")!));
  if (!headersOk) {
    cancelBody(hit.body);
    return null;
  }
  const read = await readBounded(hit, MAX_CACHED_RESPONSE_BYTES, inv.signal);
  if (!read.ok || inv.expired()) return null;
  const parsed = parseBoundedJson(read.text);
  return parsed.ok && cachedShape(route, parsed.value) ? parsed.value : null;
}

/** The route's response shape, complete: enough to know it is a whole, finished answer, not a full protocol re-check. */
function cachedShape(route: Route, b: unknown): boolean {
  if (!isRecord(b) || !isRecord(b.coverage)) return false;
  const c = b.coverage;
  if (c.complete !== true || c.stoppedBy !== null || typeof c.requestsUsed !== "number" || typeof c.requestLimit !== "number") return false;
  if (route === "inspect") return typeof b.verdict === "string" && ["usable", "not-usable", "not-found", "error"].includes(b.verdict) && typeof b.headline === "string" && Array.isArray(b.steps) && typeof b.inspectedAt === "string";
  if (route === "search")
    return isRecord(b.query) && Array.isArray(b.stores) && Array.isArray(b.listings) && isRecord(b.discogs) && b.discogs.complete === true && c.storesIncomplete === 0 && c.enrichmentIncomplete === false && typeof b.rejectedStores === "number";
  return Array.isArray(b.findings) && isRecord(b.verdicts) && typeof b.domains === "number" && c.domainsIncomplete === 0;
}
