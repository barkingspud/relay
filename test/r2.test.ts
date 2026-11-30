// R2.1 release blockers: CD-14 cache isolation, RELAY-006 MCP response validation, RELAY-007 UCP
// compatibility gates, RELAY-010 malformed-input isolation. Every test uses synthetic hosts, fake
// markers and in-memory fetch and cache doubles; no network, no credentials.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheKey, createHandler } from "../src/index";
import { inspect, inspectWithRouting } from "../src/inspect";
import { Invocation, readBounded } from "../src/limits";
import { runSample } from "../src/sample";
import { containStore, extractResult, parseRpcBody, searchStores, SseReader } from "../src/search";
import type { Fetcher } from "../src/types";
import { validateDocument } from "../src/validate";
import { fakeNet, fixture, PLATFORM_ROUTES, type Route } from "./helpers";

const STORE = "www.records.example";
const MCP = "https://records.platform.example/api/ucp/mcp";
const PROFILE = "https://relay.test/ucp/profile.json";
const POPPY_URL = `https://${STORE}/.well-known/poppy.json`;
const UCP_URL = `https://${STORE}/.well-known/ucp`;
const UCP_V = "2026-08-25";
const json = (v: unknown) => JSON.stringify(v);
const MARKER = "SYNTHETIC_CONFIDENTIAL_MARKER_7Q";

// ---------- doubles ----------

class FakeCache {
  store = new Map<string, { body: string; headers: [string, string][] }>();
  matched: string[] = [];
  puts: { key: string; body: string; headers: Headers }[] = [];
  async match(req: Request): Promise<Response | undefined> {
    this.matched.push(req.url);
    const e = this.store.get(req.url);
    return e ? new Response(e.body, { headers: e.headers }) : undefined;
  }
  async put(req: Request, res: Response): Promise<void> {
    const body = await res.text();
    this.puts.push({ key: req.url, body, headers: res.headers });
    this.store.set(req.url, { body, headers: [...res.headers.entries()] });
  }
}
function installCache(): FakeCache {
  const cache = new FakeCache();
  vi.stubGlobal("caches", { default: cache });
  return cache;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const innerKey = (k: string) => `https://cache.relay.internal/${encodeURIComponent(k)}`;
/** A response-cache key under an explicit namespace version (the current one or a legacy one). */
const outerKey = (path: string, route: string, params: Record<string, string>, ns: string) =>
  cacheKey(new URL(`https://relay.test${path}`), route, params).url.replace(/response-cache\.relay\.internal\/v\d+\//, `response-cache.relay.internal/${ns}/`);
const STORED_HEADERS: [string, string][] = [
  ["content-type", "application/json; charset=utf-8"],
  ["cache-control", "public, max-age=300"],
  ["access-control-allow-origin", "*"],
  ["x-relay-cache", "miss"],
  ["x-relay-complete", "1"],
];
const coverage = { complete: true, stoppedBy: null, requestLimit: 46, requestsUsed: 3, cacheOpsSkipped: 0, deadlineMs: 20000 };
const legacySearchBody = () => ({
  query: { raw: "Aja", text: "Aja", maxPriceMinor: null, minGrade: null, hints: [] },
  searchedAt: "2026-11-01T00:00:00.000Z",
  profile: PROFILE,
  stores: [{ store: STORE, storeName: MARKER, status: "ok", note: MARKER, exchanges: [], found: 1, capped: false }],
  listings: [{ store: STORE, storeName: MARKER, productId: "gid://legacy/1", title: `Aja ${MARKER}`, discogs: { releaseId: 1, url: "https://www.discogs.com/release/1", title: MARKER, how: "barcode" } }],
  discogs: { enabled: true, complete: true, note: MARKER, exchanges: [] },
  rejectedStores: 0,
  coverage: { ...coverage, storesIncomplete: 0, enrichmentIncomplete: false },
});
const legacyInspectBody = () => ({ verdict: "usable", headline: MARKER, steps: [], inspectedAt: "2026-11-01T00:00:00.000Z", coverage });
const legacySampleBody = () => ({ findings: [], verdicts: { usable: 9 }, domains: 9, headline: MARKER, coverage: { ...coverage, domainsIncomplete: 0 } });

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { c: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(pending) };
};
async function get(path: string, env: Record<string, string> = {}, make: () => Invocation = () => new Invocation()) {
  const h = createHandler({ invocation: make });
  const { c, settle } = ctx();
  const res = await h.fetch(new Request(`https://relay.test${path}`), env, c);
  const text = await res.text();
  await settle();
  return { res, text, body: JSON.parse(text) as Record<string, any> };
}

// ---------- fixtures ----------

const poppy04 = () => JSON.parse(fixture("platform-0.4.poppy.json")) as Record<string, any>;
const ucpProfile = () => JSON.parse(fixture("platform.ucp.json")) as { ucp: Record<string, any> };
const searchBody = () => JSON.parse(fixture("platform.search.json")) as Record<string, any>;
const catalog = (extra: Record<string, unknown> = {}) => ({ ucp: { version: UCP_V }, products: searchBody().result.structuredContent.products, ...extra });
const rpc = (result: unknown, extra: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, result, ...extra });

/** The platform routes with the UCP profile, poppy.json or catalog response replaced. */
function routes(opts: { profile?: unknown; poppy?: unknown; mcp?: Route; extra?: Record<string, Route> } = {}): Record<string, Route> {
  return {
    ...PLATFORM_ROUTES,
    ...(opts.poppy !== undefined ? { [POPPY_URL]: typeof opts.poppy === "string" ? opts.poppy : json(opts.poppy) } : {}),
    ...(opts.profile !== undefined ? { [UCP_URL]: typeof opts.profile === "string" ? opts.profile : json(opts.profile) } : {}),
    [MCP]: opts.mcp ?? fixture("platform.search.json"),
    ...opts.extra,
  };
}
/** The routes moved to another store host and platform host. */
function moved(host: string, platform: string, base: Record<string, Route>): Record<string, Route> {
  const out: Record<string, Route> = {};
  const move = (s: string) => s.replaceAll(STORE, host).replaceAll("records.platform.example", platform);
  for (const [k, v] of Object.entries(base)) out[move(k)] = typeof v === "string" ? move(v) : v;
  return out;
}
const mcpCalls = (net: { calls: { url: string }[] }, url = MCP) => net.calls.filter((c) => c.url === url).length;
const searchOnce = (net: Fetcher, stores = [STORE], inv?: Invocation) => searchStores("Aja", stores, { fetcher: net, profileUrl: PROFILE, invocation: inv });

// ======================================================================
// CD-14 — previous-producer cache isolation
// ======================================================================

describe("CD-14: new cache namespaces isolate the previous producer", () => {
  it("C14-01: legacy /v6 shared responses are never returned for inspect, sample or search", async () => {
    const cache = installCache();
    const searchParams = { q: "Aja", stores: STORE, invalid: "0" };
    cache.store.set(outerKey("/api/search?q=Aja", "search", searchParams, "v6"), { body: json(legacySearchBody()), headers: STORED_HEADERS });
    cache.store.set(outerKey("/api/inspect?domain=x", "inspect", { domain: STORE, fallback: "" }, "v6"), { body: json(legacyInspectBody()), headers: STORED_HEADERS });
    cache.store.set(outerKey("/api/sample", "sample", {}, "v6"), { body: json(legacySampleBody()), headers: STORED_HEADERS });
    vi.stubGlobal("fetch", fakeNet(routes()));

    const s = await get(`/api/search?q=Aja&stores=${STORE}`);
    const i = await get(`/api/inspect?domain=${STORE}`);
    const sm = await get(`/api/sample`);
    for (const r of [s, i, sm]) {
      expect(r.text).not.toContain(MARKER);
      expect(r.res.headers.get("x-relay-cache")).toBe("miss");
    }
    expect(s.body.listings.length).toBeGreaterThan(0);
    // The legacy namespace isn't even looked up, and new entries go under /v7/.
    expect(cache.matched.some((k) => k.includes("response-cache.relay.internal/v6/"))).toBe(false);
    expect(cache.matched.some((k) => k.includes("response-cache.relay.internal/v7/"))).toBe(true);
    expect(cache.puts.filter((p) => p.key.includes("response-cache.relay.internal/")).every((p) => p.key.includes("/v7/"))).toBe(true);
  });

  it("C14-02: a legacy discovery:v5 record can't route, make a store eligible, or be inherited", async () => {
    const cache = installCache();
    const LEGACY_MCP = "https://legacy.platform.example/api/ucp/mcp";
    const legacy = { host: STORE, storeName: MARKER, discovery: { verdict: "usable", headline: MARKER, declaredVersion: "0.4", chosenVersion: "0.4", fallback: true, signedOutOnly: false }, mcpEndpoint: LEGACY_MCP, catalogSearch: true };
    cache.store.set(innerKey(`discovery:v5:${STORE}`), { body: json({ [STORE]: legacy }), headers: [] });
    // Fresh discovery says the store offers no catalog search: the legacy record must not override that.
    const profile = ucpProfile();
    delete profile.ucp.capabilities["dev.ucp.shopping.catalog.search"];
    const net = fakeNet(routes({ profile, extra: { [LEGACY_MCP]: fixture("platform.search.json") } }));
    const r = await searchOnce(net);
    expect(net.calls.some((c) => c.url === LEGACY_MCP)).toBe(false);
    expect(mcpCalls(net)).toBe(0);
    expect(r.stores[0]!.status).toBe("no-ucp");
    expect(JSON.stringify(r)).not.toContain(MARKER);
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:v5:")))).toBe(false);
    const written = cache.puts.filter((p) => p.key.includes(encodeURIComponent("discovery:")));
    expect(written.length).toBe(1);
    expect(written[0]!.key).toContain(encodeURIComponent(`discovery:v6:${STORE}`));
    expect(written[0]!.body).not.toContain(MARKER);
    expect(written[0]!.body).not.toContain("legacy.platform.example");
  });

  it("C14-03: late writes to either old namespace don't affect later requests", async () => {
    const cache = installCache();
    vi.stubGlobal("fetch", fakeNet(routes()));
    const first = await get(`/api/search?q=Aja&stores=${STORE}`);
    expect(first.res.headers.get("x-relay-cache")).toBe("miss");
    // A previous producer still running writes to its namespaces after the new one is live.
    cache.store.set(outerKey("/api/search?q=Aja", "search", { q: "Aja", stores: STORE, invalid: "0" }, "v6"), { body: json(legacySearchBody()), headers: STORED_HEADERS });
    cache.store.set(innerKey(`discovery:v5:${STORE}`), { body: json({ [STORE]: { host: STORE, storeName: MARKER } }), headers: [] });
    const second = await get(`/api/search?q=Aja&stores=${STORE}`);
    expect(second.res.headers.get("x-relay-cache")).toBe("hit");
    expect(second.text).not.toContain(MARKER);
    const direct = await searchOnce(fakeNet(routes()));
    expect(JSON.stringify(direct)).not.toContain(MARKER);
  });

  it("C14-04: responses and discovery records written under the new namespaces are reused", async () => {
    const cache = installCache();
    const net = fakeNet(routes());
    vi.stubGlobal("fetch", net);
    const a = await get(`/api/search?q=Aja&stores=${STORE}`);
    const b = await get(`/api/search?q=Aja&stores=${STORE}`);
    expect(a.res.headers.get("x-relay-cache")).toBe("miss");
    expect(b.res.headers.get("x-relay-cache")).toBe("hit");
    expect(b.body.listings).toEqual(a.body.listings);
    const outerPut = cache.puts.find((p) => p.key.includes("response-cache.relay.internal/v7/"))!;
    expect(outerPut.headers.get("cache-control")).toBe("public, max-age=300");
    // Discovery reuse, below the response cache, from a cold cache.
    const inner = installCache();
    const d = fakeNet(routes());
    await searchOnce(d);
    await searchStores("Kind of Blue", [STORE], { fetcher: d, profileUrl: PROFILE });
    expect(d.calls.filter((c) => c.url === POPPY_URL)).toHaveLength(1);
    expect(mcpCalls(d)).toBe(2);
    const discoveryPut = inner.puts.find((p) => p.key.includes(encodeURIComponent("discovery:v6:")))!;
    expect(discoveryPut.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("C14-05: credential-free search makes no Discogs request and no Discogs cache operation; links still work", async () => {
    const cache = installCache();
    const net = fakeNet(routes());
    vi.stubGlobal("fetch", net);
    const r = await get(`/api/search?q=Aja&stores=${STORE}`);
    expect(r.body.discogs.enabled).toBe(false);
    expect(net.calls.some((c) => c.url.includes("discogs.com"))).toBe(false);
    expect([...cache.matched, ...cache.puts.map((p) => p.key)].some((k) => k.includes(encodeURIComponent("discogs:")))).toBe(false);
    expect(r.body.listings.length).toBeGreaterThan(0);
    for (const l of r.body.listings) expect(l.discogs).toMatchObject({ how: "search-link", releaseId: null, url: expect.stringMatching(/^https:\/\/www\.discogs\.com\/search\/\?q=/) });
  });

  it("C14-06: the Discogs answer namespace and every TTL are unchanged", async () => {
    const cache = installCache();
    const BARCODE = "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3";
    const net = fakeNet(routes({ extra: { [BARCODE]: json({ results: [{ id: 42, title: "Steely Dan - Aja" }] }) } }));
    await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "fake-key", secret: "fake-secret" } });
    const discogsPut = cache.puts.find((p) => p.key.includes(encodeURIComponent("discogs:")))!;
    expect(discogsPut.key).toBe(innerKey("discogs:answers:v4"));
    expect(discogsPut.headers.get("cache-control")).toBe("public, max-age=86400");
  });
});

// ======================================================================
// RELAY-006 — MCP response validation
// ======================================================================

describe("RELAY-006: only a valid, matching catalog response produces listings", () => {
  const storeFor = async (mcp: Route) => {
    const net = fakeNet(routes({ mcp }));
    const r = await searchOnce(net);
    return { r, store: r.stores[0]!, net };
  };
  const failsWithoutListings = async (mcp: Route) => {
    const { r, store } = await storeFor(mcp);
    expect(store.status).toBe("error");
    expect(store.found).toBe(0);
    expect(r.listings).toEqual([]);
    return store;
  };

  it("MCP-01: a valid matching response produces the expected listings", async () => {
    const { r, store } = await storeFor(fixture("platform.search.json"));
    expect(store.status).toBe("ok");
    expect(r.listings.map((l) => l.productId).sort()).toEqual(["gid://shop/Product/1", "gid://shop/Product/2", "gid://shop/Product/3", "gid://shop/Product/4"]);
  });

  it("MCP-02: a valid empty catalog is a successful zero-result search", async () => {
    const { r, store } = await storeFor(json(rpc({ structuredContent: catalog({ products: [] }) })));
    expect(store.status).toBe("ok");
    expect(store.found).toBe(0);
    expect(r.listings).toEqual([]);
  });

  it("MCP-03: HTTP 4xx/5xx with a success-shaped JSON body is a store failure", async () => {
    for (const status of [400, 404, 429, 500, 503]) {
      const store = await failsWithoutListings({ status, body: fixture("platform.search.json") });
      expect(store.note).toContain(`HTTP ${status}`);
    }
  });

  it("MCP-04: a wrong, missing or incompatible response id or version can't succeed", async () => {
    const valid = rpc({ structuredContent: catalog() });
    const cases: unknown[] = [
      { ...valid, id: 2 },
      { ...valid, id: "1" },
      { ...valid, id: null },
      (({ id: _id, ...rest }) => rest)(valid),
      { ...valid, jsonrpc: "1.0" },
      (({ jsonrpc: _v, ...rest }) => rest)(valid),
    ];
    for (const c of cases) await failsWithoutListings(json(c));
  });

  it("MCP-05: JSON-RPC errors and contradictory envelopes produce no listings", async () => {
    await failsWithoutListings(json({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "nope" } }));
    await failsWithoutListings(json({ ...rpc({ structuredContent: catalog() }), error: { code: -32603, message: "both" } }));
    await failsWithoutListings(json({ jsonrpc: "2.0", id: 1, error: null, result: { structuredContent: catalog() } }));
    await failsWithoutListings(json({ jsonrpc: "2.0", id: 1, result: [catalog()] }));
    await failsWithoutListings(json({ jsonrpc: "2.0", id: 1, result: null }));
  });

  it("MCP-06: isError: true rejects otherwise valid-looking structured or text content", async () => {
    await failsWithoutListings(json(rpc({ isError: true, structuredContent: catalog() })));
    await failsWithoutListings(json(rpc({ isError: true, content: [{ type: "text", text: json(catalog()) }] })));
    await failsWithoutListings(json(rpc({ isError: "false", structuredContent: catalog() })));
  });

  it("MCP-07: missing, null or non-array products are a structured failure, not an empty success", async () => {
    for (const products of [undefined, null, {}, "none", 3])
      await failsWithoutListings(json(rpc({ structuredContent: { ucp: { version: UCP_V }, ...(products === undefined ? {} : { products }) } })));
    // The catalog response's UCP metadata is required too, at the negotiated version.
    await failsWithoutListings(json(rpc({ structuredContent: { products: [] } })));
    await failsWithoutListings(json(rpc({ structuredContent: { ucp: { version: "2026-01-11" }, products: [] } })));
    await failsWithoutListings(json(rpc({ structuredContent: { ucp: { version: UCP_V, status: "error" }, products: catalog().products, messages: [{ type: "error", code: "x" }] } })));
    // Text content that isn't a catalog is a failure too.
    await failsWithoutListings(json(rpc({ content: [{ type: "text", text: "no products here" }] })));
    await failsWithoutListings(json(rpc({ structuredContent: "not an object" })));
  });

  it("MCP-08: structured and JSON text-content catalog responses are both supported", async () => {
    const structured = await storeFor(json(rpc({ structuredContent: catalog(), content: [{ type: "text", text: json(catalog()) }] })));
    const text = await storeFor(json(rpc({ content: [{ type: "text", text: json(catalog()) }] })));
    expect(structured.store.status).toBe("ok");
    expect(text.store.status).toBe("ok");
    expect(text.r.listings.map((l) => l.productId)).toEqual(structured.r.listings.map((l) => l.productId));
    expect(text.r.listings.length).toBe(4);
  });

  const sse = (body: string): Route => ({ body, headers: { "content-type": "text/event-stream" } });
  const multiline = (v: unknown) =>
    json(v)
      .replace(/,"result":/, ',\n"result":')
      .split("\n")
      .map((l) => `data: ${l}`)
      .join("\n");

  it("MCP-09: multiline SSE with unrelated events returns the matching response", async () => {
    const body = [
      ": keep-alive comment",
      "",
      "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}",
      "",
      "event: ping\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"structuredContent\":{\"ucp\":{\"version\":\"2026-08-25\"},\"products\":[]}}}",
      "",
      `event: message\ndata: ${json(rpc({ structuredContent: catalog({ products: [] }) }, { id: 7 }))}`,
      "",
      `id: 3\nevent: message\n${multiline(rpc({ structuredContent: catalog() }))}`,
      "",
      `data: ${json(rpc({ structuredContent: catalog({ products: [] }) }))}`,
      "",
      "",
    ].join("\n");
    const { r, store } = await storeFor(sse(body));
    expect(store.status).toBe("ok");
    // The first matching message event wins, not the last line of the stream.
    expect(r.listings.length).toBe(4);
    // CRLF framing works too.
    const crlf = await storeFor(sse(body.replace(/\n/g, "\r\n")));
    expect(crlf.store.status).toBe("ok");
    expect(crlf.r.listings.length).toBe(4);
    // The parser on its own.
    expect(extractResult(parseRpcBody(body, "text/event-stream", 1), 1)).toMatchObject({ ok: true });
  });

  it("MCP-10: a complete matching SSE response succeeds without waiting for the stream to close", async () => {
    let cancelled = false;
    const enc = new TextEncoder();
    const event = enc.encode(`event: message\ndata: ${json(rpc({ structuredContent: catalog() }))}\n\n`);
    let sent = false;
    const net = fakeNet(routes());
    const f: Fetcher = async (url, init) => {
      if (url !== MCP) return net(url, init);
      return new Response(
        new ReadableStream({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(event);
              return;
            }
            return new Promise<void>(() => {}); // never closes
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const started = Date.now();
    const r = await searchStores("Aja", [STORE], { fetcher: f, profileUrl: PROFILE, invocation: new Invocation({ upstreamTimeoutMs: 3000 }) });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.stores[0]!.status).toBe("ok");
    expect(r.listings.length).toBe(4);
    await new Promise((res) => setTimeout(res, 10));
    expect(cancelled).toBe(true);
  });

  it("MCP-11: no terminal response, malformed events, oversized streams and timeouts end within limits", async () => {
    const notice = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n';
    expect((await failsWithoutListings(sse(notice.repeat(3)))).note).toMatch(/no JSON-RPC response|matching/i);
    await failsWithoutListings(sse("event: message\ndata: {not json\n\nevent: message\ndata: [1,2\n\n"));
    // Oversized: more than the MCP body limit, with no terminal response.
    const big = await failsWithoutListings(sse(`data: ${"x".repeat(2 * 1024 * 1024 + 10)}\n\n`));
    expect(big.exchanges[0]!.outcome).toBe("too-large");
    // An open stream that never sends the response hits the store's own timeout.
    const net = fakeNet(routes());
    const f: Fetcher = async (url, init) =>
      url === MCP ? new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(notice)), pull: () => new Promise<void>(() => {}) }), { headers: { "content-type": "text/event-stream" } }) : net(url, init);
    const started = Date.now();
    const r = await searchStores("Aja", [STORE], { fetcher: f, profileUrl: PROFILE, invocation: new Invocation({ upstreamTimeoutMs: 150 }) });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.stores[0]!.status).toBe("error");
    expect(r.stores[0]!.exchanges[0]!.outcome).toBe("timeout");
    // The invocation deadline is Relay's own limit: incomplete, not a store failure.
    const d = await searchStores("Aja", [STORE], { fetcher: f, profileUrl: PROFILE, invocation: new Invocation({ deadlineMs: 300 }) });
    expect(d.stores[0]!.status).toBe("incomplete");
    expect(d.coverage.complete).toBe(false);
  });

  it("MCP-12: upstream error text and synthetic markers never reach notes, traces or the cache", async () => {
    const cache = installCache();
    const bodies: Route[] = [
      json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: MARKER, data: { detail: MARKER } } }),
      json(rpc({ isError: true, content: [{ type: "text", text: MARKER }], structuredContent: { ucp: { version: UCP_V }, products: [], messages: [{ code: "e", content: MARKER }] } })),
      json(rpc({ structuredContent: { ucp: { version: UCP_V, status: "error" }, messages: [{ type: "error", code: "invalid_query", content: MARKER }] } })),
      { status: 500, body: json({ jsonrpc: "2.0", id: 1, error: { code: -1, message: MARKER } }) },
      { body: `event: message\ndata: ${json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: MARKER } })}\n\n`, headers: { "content-type": "text/event-stream" } },
      json(rpc({ structuredContent: { ucp: { version: UCP_V }, products: MARKER } })),
    ];
    for (const mcp of bodies) {
      const net = fakeNet(routes({ mcp }));
      const r = await searchOnce(net);
      expect(r.stores[0]!.status).toBe("error");
      expect(JSON.stringify(r)).not.toContain(MARKER);
      vi.stubGlobal("fetch", net);
      const h = await get(`/api/search?q=Aja&stores=${STORE}`);
      expect(h.text).not.toContain(MARKER);
    }
    for (const p of cache.puts) expect(p.body).not.toContain(MARKER);
  });
});

// ======================================================================
// RELAY-007 — UCP compatibility gates
// ======================================================================

describe("RELAY-007: catalog search runs only on a compatible UCP declaration", () => {
  const noPost = async (opts: Parameters<typeof routes>[0]) => {
    const net = fakeNet(routes(opts));
    const r = await searchOnce(net);
    expect(mcpCalls(net)).toBe(0);
    expect(net.calls.every((c) => c.init.method !== "POST")).toBe(true);
    expect(r.listings).toEqual([]);
    return r.stores[0]!;
  };
  const withProfile = (edit: (u: Record<string, any>) => void) => {
    const p = ucpProfile();
    edit(p.ucp);
    return p;
  };
  const withPoppy = (edit: (d: Record<string, any>) => void) => {
    const d = poppy04();
    edit(d);
    return d;
  };

  it("UCP-01: compatible 0.4 fallback and 1.0 documents stay usable", async () => {
    const legacy = fakeNet(routes());
    const r04 = await searchOnce(legacy);
    expect(r04.stores[0]!).toMatchObject({ status: "ok", discovery: { fallback: true } });
    expect(mcpCalls(legacy)).toBe(1);
    const doc10 = withPoppy((d) => {
      d.protocol_version = "1.0";
      d.agent.protocols = d.agent.protocols.map((p: Record<string, unknown>) => ({ ...p, description: "Ask the store" }));
    });
    const net10 = fakeNet(routes({ poppy: doc10 }));
    const r10 = await searchOnce(net10);
    expect(r10.stores[0]!).toMatchObject({ status: "ok", discovery: { fallback: false, chosenVersion: "1.0" } });
    expect(r10.listings.length).toBe(4);
  });

  it("UCP-02: a missing or unsupported ucp extension declaration means zero catalog POSTs", async () => {
    for (const ext of [undefined, [], [{ version: "2" }], [{ version: 1 }], { version: "1" }, "1", [{}]]) {
      const store = await noPost({ poppy: withPoppy((d) => (ext === undefined ? delete d.extensions.ucp : (d.extensions.ucp = ext))) });
      expect(store.status).not.toBe("ok");
    }
  });

  it("UCP-03: a malformed or unsupported profile version means zero catalog POSTs", async () => {
    for (const v of ["2026-01-11", "2027-01-01", "draft", "2026-8-25", 20260825, null, undefined])
      await noPost({ profile: withProfile((u) => (v === undefined ? delete u.version : (u.version = v))) });
    await noPost({ profile: withProfile((u) => (u.services = [])) });
    await noPost({ profile: { notucp: true } });
  });

  it("UCP-04: a missing, empty, malformed or incompatible catalog capability means zero catalog POSTs", async () => {
    const S = "dev.ucp.shopping.catalog.search";
    for (const decl of [undefined, [], {}, "yes", [null], [{}], [{ version: "2026-01-11" }], [{ version: 20260825 }], [{ version: "2026-08-25 " }]])
      await noPost({ profile: withProfile((u) => (decl === undefined ? delete u.capabilities[S] : (u.capabilities[S] = decl))) });
    await noPost({ profile: withProfile((u) => (u.capabilities = [S])) });
    // An inherited property name isn't a declaration.
    await noPost({ profile: withProfile((u) => (u.capabilities = JSON.parse('{"__proto__":{"dev.ucp.shopping.catalog.search":[{"version":"2026-08-25"}]}}'))) });
  });

  it("UCP-05: malformed or incompatible MCP service bindings mean zero catalog POSTs", async () => {
    const bindings: unknown[] = [
      [{ version: "2026-01-11", transport: "mcp", endpoint: MCP }],
      [{ transport: "mcp", endpoint: MCP }],
      [{ version: UCP_V, transport: "rest", endpoint: MCP }],
      [{ version: UCP_V, transport: "MCP", endpoint: MCP }],
      [{ version: UCP_V, transport: "mcp" }],
      [{ version: UCP_V, transport: "mcp", endpoint: MCP.replace("https:", "http:") }],
      [{ version: UCP_V, transport: "mcp", endpoint: 42 }],
      { version: UCP_V, transport: "mcp", endpoint: MCP },
      "mcp",
    ];
    for (const b of bindings) await noPost({ profile: withProfile((u) => (u.services["dev.ucp.shopping"] = b)) });
    // The MCP binding has to be the shopping service's: a common-service binding doesn't count.
    await noPost({ profile: withProfile((u) => delete u.services["dev.ucp.shopping"]) });
  });

  it("UCP-06: with an incompatible first binding, only the compatible later binding is called", async () => {
    const OLD = "https://old.platform.example/api/ucp/mcp";
    const profile = withProfile((u) => {
      u.services["dev.ucp.shopping"] = [{ version: "2026-01-11", transport: "mcp", endpoint: OLD }, { version: UCP_V, transport: "embedded" }, { version: UCP_V, transport: "mcp", endpoint: MCP }];
    });
    const net = fakeNet(routes({ profile, extra: { [OLD]: fixture("platform.search.json") } }));
    const r = await searchOnce(net);
    expect(net.calls.filter((c) => c.init.method === "POST").map((c) => c.url)).toEqual([MCP]);
    expect(r.stores[0]!.status).toBe("ok");
    expect(r.stores[0]!.endpoint).toBe(MCP);
  });

  it("UCP-07: valid cross-origin endpoints work; prohibited destinations get zero requests", async () => {
    const CROSS = "https://catalog.elsewhere.example/mcp?shop=records";
    const cross = fakeNet(routes({ profile: withProfile((u) => (u.services["dev.ucp.shopping"] = [{ version: UCP_V, transport: "mcp", endpoint: CROSS }])), extra: { [CROSS]: fixture("platform.search.json") } }));
    const ok = await searchOnce(cross);
    expect(ok.stores[0]!.status).toBe("ok");
    expect(mcpCalls(cross, CROSS)).toBe(1);
    for (const bad of ["https://127.0.0.1/mcp", "https://user:pw@records.platform.example/mcp", "https://records.platform.example:8443/mcp", "https://localhost/mcp"]) {
      const calls: string[] = [];
      const base = fakeNet(routes({ profile: withProfile((u) => (u.services["dev.ucp.shopping"] = [{ version: UCP_V, transport: "mcp", endpoint: bad }])) }));
      const net: Fetcher = (url, init) => (calls.push(url), base(url, init));
      const r = await searchOnce(net);
      expect(calls.some((c) => !c.startsWith(`https://${STORE}/`))).toBe(false);
      expect(r.stores[0]!.status).toBe("no-ucp");
    }
  });

  it("UCP-08: cached discovery can't bypass compatibility or destination checks", async () => {
    const cache = installCache();
    const discovery = { verdict: "usable", headline: "ok", declaredVersion: "0.4", chosenVersion: "0.4", fallback: true, signedOutOnly: false };
    const LEGACY_SHAPE = { host: STORE, storeName: null, discovery, mcpEndpoint: MCP, catalogSearch: true };
    // A record without the compatibility evidence is not used: the store is rediscovered.
    cache.store.set(innerKey(`discovery:v6:${STORE}`), { body: json({ [STORE]: LEGACY_SHAPE }), headers: [] });
    const profile = withProfile((u) => (u.version = "2026-01-11"));
    const net = fakeNet(routes({ profile }));
    const r = await searchOnce(net);
    expect(net.calls.some((c) => c.url === POPPY_URL)).toBe(true);
    expect(mcpCalls(net)).toBe(0);
    expect(r.stores[0]!.status).toBe("no-ucp");
    // A record naming another UCP version is not used either.
    cache.store.set(innerKey(`discovery:v6:${STORE}`), { body: json({ [STORE]: { ...LEGACY_SHAPE, ucpVersion: "2026-01-11" } }), headers: [] });
    const net2 = fakeNet(routes({ profile }));
    await searchOnce(net2);
    expect(mcpCalls(net2)).toBe(0);
    // A compatible record whose endpoint no longer passes the destination policy is never called.
    const BLOCKED = "https://10.0.0.1/mcp";
    cache.store.set(innerKey(`discovery:v6:${STORE}`), { body: json({ [STORE]: { ...LEGACY_SHAPE, mcpEndpoint: BLOCKED, ucpVersion: UCP_V } }), headers: [] });
    const calls: string[] = [];
    const base = fakeNet(routes());
    await searchOnce((url, init) => (calls.push(url), base(url, init)));
    expect(calls).not.toContain(BLOCKED);
    // A compatible cached record is reused.
    const fresh = installCache();
    const n = fakeNet(routes());
    await searchOnce(n);
    await searchOnce(n);
    expect(n.calls.filter((c) => c.url === POPPY_URL)).toHaveLength(1);
    expect(mcpCalls(n)).toBe(2);
    expect(fresh.puts.find((p) => p.key.includes(encodeURIComponent("discovery:v6:")))!.body).toContain(`"ucpVersion":"${UCP_V}"`);
  });

  it("UCP-09: unsupported advertisements are explained, and not shown as executable catalog support", async () => {
    const profile = withProfile((u) => {
      u.version = "2026-01-11";
      u.services["dev.ucp.shopping"] = [{ version: "2026-01-11", transport: "mcp", endpoint: MCP }];
      u.capabilities["dev.ucp.shopping.catalog.search"] = [{ version: "2026-01-11" }];
    });
    const report = await inspect(STORE, fakeNet(routes({ profile })), new Date(), { fallback04: true });
    const checks = report.steps.flatMap((s) => s.checks);
    expect(checks.find((c) => c.id === "ucp.version")?.message).toContain("2026-01-11");
    expect(checks.some((c) => c.id === "ucp.catalog.unsupported")).toBe(true);
    expect(report.ucp!.version).toBe("2026-01-11");
    expect(report.ucp!.capabilities).toContain("dev.ucp.shopping.catalog.search");
    expect(report.ucp!.mcpEndpoint).toBeNull();
    expect(report.signedOut).not.toContain("Search the catalog (UCP)");
    // The Poppy verdict itself is unchanged by UCP compatibility.
    const fine = await inspect(STORE, fakeNet(routes()), new Date(), { fallback04: true });
    expect(report.verdict).toBe(fine.verdict);
    expect(fine.signedOut).toContain("Search the catalog (UCP)");
    expect(fine.ucp!.mcpEndpoint).toBe(MCP);
    expect(fine.steps.flatMap((s) => s.checks).some((c) => c.id === "ucp.catalog.ok")).toBe(true);
    // An unsupported extension version is explained too.
    const ext = await inspect(STORE, fakeNet(routes({ poppy: withPoppy((d) => (d.extensions.ucp = [{ version: "2" }])) })), new Date(), { fallback04: true });
    expect(ext.steps.flatMap((s) => s.checks).some((c) => c.id === "ucp.ext.version")).toBe(true);
    expect(ext.ucp?.mcpEndpoint ?? null).toBeNull();
  });

  it("UCP-10: routing for a compatible document is unchanged", async () => {
    const { report, routing } = await inspectWithRouting(STORE, fakeNet(routes()), new Date(), { fallback04: true, signedOutOnly: true });
    expect(report.verdict).toBe("usable");
    expect(routing).toMatchObject({ mcpEndpoint: MCP, catalogSearch: true });
  });
});

// ======================================================================
// RELAY-010 — malformed upstream input isolation
// ======================================================================

describe("RELAY-010: malformed upstream input stays inside its store or domain", () => {
  const SECOND = "second.records.example";
  const SECOND_MCP = "https://records.second-platform.example/api/ucp/mcp";
  const twoStores = (bad: Record<string, Route>) => ({ ...routes(), ...moved(SECOND, "records.second-platform.example", { ...routes(), ...bad }) });
  const inheritedNames = '{"ucp":[{"version":"1"}],"constructor":[{"version":"1"}],"toString":[{"version":"1"}],"hasOwnProperty":[{"version":"1"}],"__proto__":[{"version":"1"}]}';
  const poppyWithExtensions = (ext: string) => fixture("platform-0.4.poppy.json").replace(/"extensions"\s*:\s*\{[^{}]*\{[^{}]*\}[^{}]*\}/, `"extensions":${ext}`);

  it("MAL-01: a malformed redirect Location gives a structured result and no request to it", async () => {
    const net = fakeNet({ [POPPY_URL]: { status: 301, headers: { location: "https://[bad host/x" } } });
    vi.stubGlobal("fetch", net);
    const r = await get(`/api/inspect?domain=${STORE}`);
    expect(r.res.status).toBe(200);
    expect(r.body.verdict).toBe("not-usable");
    expect(r.body.steps[0].checks.some((c: { id: string }) => c.id === "fetch.redirect.invalid")).toBe(true);
    expect(net.calls).toHaveLength(1);
  });

  it("MAL-02: extension names that match inherited object properties don't throw", async () => {
    expect(poppyWithExtensions(inheritedNames)).toContain('"constructor"');
    const doc = JSON.parse(poppyWithExtensions(inheritedNames));
    const findings = validateDocument(doc, STORE);
    const ext = findings.channels.filter((c) => c.kind === "extension");
    expect(ext.map((c) => c.type)).toEqual(expect.arrayContaining(["ucp", "constructor", "toString", "hasOwnProperty", "__proto__"]));
    for (const c of ext.filter((c) => c.type !== "ucp")) expect(c.known).toBe(false);
    expect(ext.find((c) => c.type === "ucp")!.known).toBe(true);
    // Through the inspector and the Worker route too.
    vi.stubGlobal("fetch", fakeNet(routes()));
    const plain = await get(`/api/inspect?domain=${STORE}&fallback=0.4`);
    vi.stubGlobal("fetch", fakeNet(routes({ poppy: poppyWithExtensions(inheritedNames) })));
    const r = await get(`/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(r.res.status).toBe(200);
    // The same verdict as the document without those names: they are unknown extensions, nothing more.
    expect(r.body.verdict).toBe(plain.body.verdict);
    expect(r.body.verdict).not.toBe("error");
    // And inherited capability names in a UCP profile.
    const profile = ucpProfile();
    profile.ucp.capabilities = JSON.parse('{"constructor":[{"version":"2026-08-25"}],"toString":[],"__proto__":[{"version":"2026-08-25"}],"dev.ucp.shopping.catalog.search":[{"version":"2026-08-25"}]}');
    const rep = await inspect(STORE, fakeNet(routes({ profile })), new Date(), { fallback04: true });
    expect(rep.signedOut.every((s) => typeof s === "string")).toBe(true);
    expect(rep.ucp!.capabilities).toContain("constructor");
  });

  it("MAL-03: unknown extensions keep a safe diagnostic representation", () => {
    const doc = poppy04();
    doc.extensions = { ucp: [{ version: "1" }], "example.com/gift-wrap": [{ version: "9" }], operations: [{ version: "1" }] };
    const { channels, checks } = validateDocument(doc, STORE);
    expect(channels.find((c) => c.type === "example.com/gift-wrap")).toMatchObject({ known: false, note: "v9" });
    expect(channels.find((c) => c.type === "operations")).toMatchObject({ known: false, note: "v1 (1.0 defines v3)" });
    expect(checks.some((c) => c.id === "ext.reserved")).toBe(false);
  });

  it("MAL-04: malformed Unicode doesn't abort credential-free search or Discogs link generation", async () => {
    const products = catalog().products;
    products[0].title = "Steely Dan - Aja \uD800 broken";
    vi.stubGlobal("fetch", fakeNet(routes({ mcp: json(rpc({ structuredContent: catalog({ products }) })) })));
    const r = await get(`/api/search?q=Aja&stores=${STORE}`);
    expect(r.res.status).toBe(200);
    expect(r.body.stores[0].status).toBe("ok");
    for (const l of r.body.listings) expect(l.discogs.url).toMatch(/^https:\/\/www\.discogs\.com\/search\/\?q=/);
  });

  it("MAL-05: one malformed store doesn't discard a healthy store's listings", async () => {
    const profile = ucpProfile();
    profile.ucp.capabilities.constructor = [{ version: UCP_V }];
    const malformed: Record<string, Route>[] = [
      { [UCP_URL]: json(profile).replace('"constructor"', '"constructor"') },
      { [POPPY_URL]: poppyWithExtensions(inheritedNames) },
      { [MCP]: json(rpc({ structuredContent: { ucp: { version: UCP_V }, products: "garbage" } })) },
    ];
    for (const bad of malformed) {
      const net = fakeNet(twoStores(bad));
      const r = await searchOnce(net, [STORE, SECOND]);
      const healthy = r.stores.find((s) => s.store === STORE)!;
      expect(healthy.status).toBe("ok");
      expect(r.listings.filter((l) => l.store === STORE).length).toBe(4);
      expect(r.stores).toHaveLength(2);
    }
    void SECOND_MCP;
  });

  /**
   * Fault injection at the domain boundary: the second store's poppy.json response object fails when
   * its Location is read the second time, which happens outside the fetch helper's own error handling.
   * Each call makes a fresh fetcher, so the fault fires on that run's own second read.
   */
  const faulty = (message = MARKER): Fetcher => {
    const healthy = fakeNet(routes());
    const second = `https://${SECOND}/.well-known/poppy.json`;
    let reads = 0;
    return async (url, init) => {
      if (url !== second) return healthy(url, init);
      const headers = new Headers({ location: `https://${SECOND}/elsewhere` });
      const read = headers.get.bind(headers);
      headers.get = (name: string) => {
        if (name === "location" && ++reads > 1) throw new TypeError(message);
        return read(name);
      };
      return { status: 301, headers, body: null, ok: false, redirected: false } as unknown as Response;
    };
  };

  it("MAL-05: an unexpected failure inside one store's work is contained with a fixed note", async () => {
    const f = faulty();
    const r = await searchOnce(f, [STORE, SECOND]);
    expect(r.stores.find((s) => s.store === STORE)!.status).toBe("ok");
    expect(r.stores.find((s) => s.store === SECOND)!.status).toBe("error");
    expect(JSON.stringify(r)).not.toContain(MARKER);
    expect(r.listings.length).toBe(4);
    const s = await runSample(faulty(), [STORE, SECOND], new Date(), new Invocation());
    expect(s.domains).toBe(2);
    // The sample inspects without the 0.4 fallback, so the healthy 0.4 store is tallied as not usable.
    expect(s.verdicts).toEqual({ "not-usable": 1, error: 1 });
    expect(s.coverage.domainsIncomplete).toBe(0);
    expect(JSON.stringify(s)).not.toContain(MARKER);
    vi.stubGlobal("fetch", faulty());
    const i = await get(`/api/inspect?domain=${SECOND}`);
    expect(i.res.status).toBe(200);
    expect(i.body.verdict).toBe("error");
    expect(i.text).not.toContain(MARKER);
    // An internal failure is never cached as a finished answer.
    expect(i.res.headers.get("cache-control")).toBe("no-store");
  });

  it("MAL-05/MAL-08: the store boundary reports an unexpected failure as that store's error, or as incomplete when Relay's limits ran out", async () => {
    const boom = async (): Promise<never> => {
      throw new TypeError(`${MARKER} at secret (file.ts:1:1)`);
    };
    const failed = await containStore(STORE, new Invocation(), boom);
    expect(failed.store).toMatchObject({ store: STORE, status: "error", found: 0, endpoint: null });
    expect(failed.listings).toEqual([]);
    expect(JSON.stringify(failed)).not.toMatch(new RegExp(`${MARKER}|file\\.ts|TypeError`));
    // A non-Error value thrown is contained the same way.
    expect((await containStore(STORE, new Invocation(), () => Promise.reject("raw string"))).store.status).toBe("error");
    // When the invocation's budget is already spent, the store is not searched, not failed.
    const spent = new Invocation({ limit: 1 });
    spent.reserve("fetch");
    expect(spent.reserve("fetch")).not.toBeNull();
    const cut = await containStore(STORE, spent, boom);
    expect(cut.store.status).toBe("incomplete");
    expect(cut.store.note).toMatch(/budget of 1 outbound operations/);
    // A healthy store's work passes through untouched.
    const ok = await containStore(STORE, new Invocation(), async () => ({ store: failed.store, listings: [] }));
    expect(ok.store).toBe(failed.store);
  });

  it("MAL-06: one malformed sample domain doesn't prevent aggregation of healthy domains", async () => {
    const net = fakeNet(twoStores({ [POPPY_URL]: poppyWithExtensions(inheritedNames) }));
    const s = await runSample(net, [STORE, SECOND], new Date(), new Invocation());
    expect(s.domains).toBe(2);
    expect(Object.values(s.verdicts).reduce((a, b) => a + b, 0)).toBe(2);
    expect(s.coverage.complete).toBe(true);
  });

  it("MAL-07: the three API routes keep their JSON contracts for malformed cases", async () => {
    const net = fakeNet(twoStores({ [POPPY_URL]: poppyWithExtensions(inheritedNames), [MCP]: "{not json" }));
    vi.stubGlobal("fetch", net);
    const i = await get(`/api/inspect?domain=${SECOND}&fallback=0.4`);
    expect(i.res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(typeof i.body.verdict).toBe("string");
    const s = await get(`/api/search?q=Aja&stores=${STORE},${SECOND}`);
    expect(Array.isArray(s.body.stores) && Array.isArray(s.body.listings)).toBe(true);
    const sm = await get(`/api/sample`);
    expect(Array.isArray(sm.body.findings) && typeof sm.body.domains === "number").toBe(true);
  });

  it("MAL-08: limit exhaustion keeps incomplete accounting and no-store", async () => {
    installCache();
    vi.stubGlobal("fetch", fakeNet(twoStores({ [POPPY_URL]: poppyWithExtensions(inheritedNames) })));
    const r = await get(`/api/search?q=Aja&stores=${STORE},${SECOND}`, {}, () => new Invocation({ limit: 3 }));
    expect(r.body.coverage.complete).toBe(false);
    expect(r.body.coverage.stoppedBy).toBe("budget");
    expect(r.body.stores.some((s: { status: string }) => s.status === "incomplete")).toBe(true);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
  });

  it("MAL-09: a failed discovery never becomes a reusable discovery record", async () => {
    const cache = installCache();
    const healthy = fakeNet(routes());
    const contained = await searchOnce(faulty("boom"), [STORE, SECOND]);
    expect(contained.stores.find((s) => s.store === SECOND)!.status).toBe("error");
    // A discovery that failed at the network is not kept either.
    const down: Fetcher = async (url, init) => (url.startsWith(`https://${SECOND}/`) ? Promise.reject(new TypeError("network down")) : healthy(url, init));
    const failed = await searchOnce(down, [STORE, SECOND]);
    expect(failed.stores.find((s) => s.store === SECOND)!.status).toBe("error");
    const puts = cache.puts.filter((p) => p.key.includes(encodeURIComponent("discovery:")));
    expect(puts.length).toBeGreaterThan(0);
    for (const p of puts) {
      expect(JSON.parse(p.body)[SECOND]).toBeUndefined();
      expect(JSON.parse(p.body)[STORE]).toBeDefined();
    }
  });

  it("MAL-10: no raw exception text, stack or marker reaches diagnostics or the shared cache", async () => {
    const cache = installCache();
    const outputs = [];
    for (const path of [`/api/search?q=Aja&stores=${STORE},${SECOND}`, `/api/sample`, `/api/inspect?domain=${SECOND}`]) {
      vi.stubGlobal("fetch", faulty(`${MARKER} at secret (file.ts:1:1)`));
      outputs.push(await get(path));
    }
    expect(outputs[2]!.body.verdict).toBe("error");
    for (const o of outputs) {
      expect(o.text).not.toContain(MARKER);
      expect(o.text).not.toMatch(/file\.ts|TypeError/);
    }
    for (const p of cache.puts) expect(p.body).not.toContain(MARKER);
  });
});

// ======================================================================
// R2.1a — targeted completion patch
// ======================================================================

describe("R2.1a MCP-05: one response-envelope contract for JSON and SSE", () => {
  const contradictory = { jsonrpc: "2.0", id: 1, method: "tools/call", result: { structuredContent: catalog() } };

  it("rejects a request/response envelope on the direct JSON path", async () => {
    expect(extractResult(contradictory, 1)).toMatchObject({ ok: false });
    expect(extractResult({ jsonrpc: "2.0", id: 1, method: "x", error: { code: -1, message: "m" } }, 1)).toMatchObject({ ok: false });
    const r = await searchOnce(fakeNet(routes({ mcp: json(contradictory) })));
    expect(r.stores[0]!.status).toBe("error");
    expect(r.listings).toEqual([]);
  });

  it("rejects the same envelope on the SSE path, and both transports still accept a valid response", async () => {
    const sseBody = `event: message\ndata: ${json(contradictory)}\n\n`;
    const r = await searchOnce(fakeNet(routes({ mcp: { body: sseBody, headers: { "content-type": "text/event-stream" } } })));
    expect(r.stores[0]!.status).toBe("error");
    expect(r.listings).toEqual([]);
    expect(extractResult(parseRpcBody(sseBody, "text/event-stream", 1), 1)).toMatchObject({ ok: false });
    // A server request that only shares the id (no result or error) is skipped, not taken as the response.
    const withRequest = `event: message\ndata: ${json({ jsonrpc: "2.0", id: 1, method: "sampling/createMessage", params: {} })}\n\nevent: message\ndata: ${json(rpc({ structuredContent: catalog() }))}\n\n`;
    const ok = await searchOnce(fakeNet(routes({ mcp: { body: withRequest, headers: { "content-type": "text/event-stream" } } })));
    expect(ok.stores[0]!.status).toBe("ok");
    expect(ok.listings.length).toBe(4);
    const plain = await searchOnce(fakeNet(routes()));
    expect(plain.stores[0]!.status).toBe("ok");
  });
});

describe("R2.1a MCP-10/MCP-11: incremental SSE termination", () => {
  const event = json(rpc({ structuredContent: catalog() }));
  /** A stream that sends `chunks` and then stays open; records whether it was cancelled. */
  const openStream = (chunks: string[]) => {
    const state = { cancelled: false };
    const enc = new TextEncoder();
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (i < chunks.length) return void c.enqueue(enc.encode(chunks[i++]!));
        return new Promise<void>(() => {});
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, res: () => new Response(body, { headers: { "content-type": "text/event-stream" } }) };
  };
  const searchWith = async (chunks: string[]) => {
    const net = fakeNet(routes());
    const s = openStream(chunks);
    const f: Fetcher = async (url, init) => (url === MCP ? s.res() : net(url, init));
    const r = await searchStores("Aja", [STORE], { fetcher: f, profileUrl: PROFILE, invocation: new Invocation({ upstreamTimeoutMs: 1500 }) });
    await new Promise((res) => setTimeout(res, 5));
    return { r, cancelled: s.state.cancelled };
  };

  for (const [name, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]] as const)
    it(`dispatches a complete ${name} event at once, even when its terminator ends the chunk`, async () => {
      const { r, cancelled } = await searchWith([`event: message${eol}data: ${event}${eol}${eol}`]);
      expect(r.stores[0]!.status).toBe("ok");
      expect(r.stores[0]!.exchanges[0]!.outcome).toBeUndefined();
      expect(r.listings.length).toBe(4);
      expect(cancelled).toBe(true);
    });

  it("consumes the LF of a CRLF split across chunks without making an extra blank line", () => {
    // Split where JSON allows whitespace, so the event's two data lines join into valid JSON.
    const cut = event.indexOf(',"result"') + 1;
    const [a, b] = [event.slice(0, cut), event.slice(cut)];
    const reader = new SseReader(1);
    // A multiline event whose CRLF is split: a duplicate line boundary would end the event early.
    for (const chunk of ["event: message\r", "\n", `data: ${a}\r`, "\n", `data: ${b}\r`, "\n\r", "\n"]) if (reader.feed(chunk)) break;
    expect(reader.result()).toMatchObject({ jsonrpc: "2.0", id: 1 });
    const strict = new SseReader(1);
    expect(strict.feed(`data: ${a}\r`)).toBe(false);
    expect(strict.feed("\n")).toBe(false);
    expect(strict.result()).toBeNull();
  });

  it("examines each character once however finely the input is fragmented", () => {
    const text = `: comment\r\nevent: message\ndata: ${"x".repeat(20000)}\n\ndata: ${event}\r\r`;
    const reader = new SseReader(1);
    let done = false;
    for (let i = 0; i < text.length && !done; i++) done = reader.feed(text[i]!);
    expect(done).toBe(true);
    expect(reader.result()).toMatchObject({ id: 1 });
    // Linear: the characters examined equal the characters fed, with no rescanning of unfinished lines.
    expect(reader.examined).toBe(text.length);
    const whole = new SseReader(1);
    whole.feed(text);
    expect(whole.examined).toBeLessThanOrEqual(text.length);
  });

  it("gives the reader only the new text of each chunk", async () => {
    const parts = ["data: a", "bc\n", "\n", "data: d\n\n"];
    const seen: string[] = [];
    const s = openStream(parts);
    const read = await readBounded(s.res(), 1024, undefined, (chunk) => (seen.push(chunk), seen.length === parts.length));
    expect(read.ok).toBe(true);
    expect(seen).toEqual(parts);
    expect(seen.join("").length).toBe(parts.join("").length);
  });

  it("keeps the byte, depth, timeout, deadline and cancellation limits on fragmented streams", async () => {
    const big = await searchWith(Array.from({ length: 40 }, () => `data: ${"y".repeat(60000)}\n`));
    expect(big.r.stores[0]!.exchanges[0]!.outcome).toBe("too-large");
    expect(big.cancelled).toBe(true);
    const deep = await searchWith([`data: ${"[".repeat(100)}${"]".repeat(100)}\r\r`, `data: ${event}\r\r`]);
    expect(deep.r.stores[0]!.status).toBe("ok");
    const stalled = await searchWith([`data: {"jsonrpc":"2.0","method":"notifications/progress"}\r`, "\r"]);
    expect(stalled.r.stores[0]!.exchanges[0]!.outcome).toBe("timeout");
    const net = fakeNet(routes());
    const s = openStream([": hello\r"]);
    const d = await searchStores("Aja", [STORE], { fetcher: async (url, init) => (url === MCP ? s.res() : net(url, init)), profileUrl: PROFILE, invocation: new Invocation({ deadlineMs: 300 }) });
    expect(d.stores[0]!.status).toBe("incomplete");
    expect(d.coverage.stoppedBy).toBe("deadline");
  });
});

describe("R2.1a UCP-09: the signed-out summary uses the catalog execution decision", () => {
  const withBinding = (bindings: unknown) => {
    const p = ucpProfile();
    p.ucp.services["dev.ucp.shopping"] = bindings;
    return p;
  };

  it("doesn't present catalog search when no eligible MCP binding exists", async () => {
    for (const b of [[{ version: UCP_V, transport: "mcp", endpoint: "https://127.0.0.1/mcp" }], [{ version: UCP_V, transport: "embedded" }], []]) {
      const report = await inspect(STORE, fakeNet(routes({ profile: withBinding(b) })), new Date(), { fallback04: true });
      expect(report.signedOut).not.toContain("Search the catalog (UCP)");
      expect(report.ucp!.capabilities).toContain("dev.ucp.shopping.catalog.search");
      expect(report.ucp!.mcpEndpoint).toBeNull();
      // Other compatible capabilities are still described.
      expect(report.signedOut).toContain("Look up products (UCP)");
      expect(report.steps.flatMap((s) => s.checks).some((c) => c.id === "ucp.catalog.unsupported")).toBe(true);
    }
  });

  it("presents compatible, eligible catalog search", async () => {
    const report = await inspect(STORE, fakeNet(routes()), new Date(), { fallback04: true });
    expect(report.signedOut).toContain("Search the catalog (UCP)");
  });
});

describe("R2.1a MAL-08: deadline exhaustion is recorded at the containment boundaries", () => {
  const expired = async (opts: ConstructorParameters<typeof Invocation>[0] = {}) => {
    const inv = new Invocation({ deadlineMs: 1, ...opts });
    await new Promise((r) => setTimeout(r, 10));
    expect(inv.expired()).toBe(true);
    return inv;
  };
  const boom = async (): Promise<never> => {
    throw new Error("internal");
  };

  it("records deadline at the store boundary, and keeps an earlier budget reason", async () => {
    const inv = await expired();
    expect(inv.stoppedBy).toBeNull();
    const r = await containStore(STORE, inv, boom);
    expect(r.store.status).toBe("incomplete");
    expect(inv.stoppedBy).toBe("deadline");
    expect(inv.coverage()).toMatchObject({ complete: false, stoppedBy: "deadline" });
    const budget = new Invocation({ limit: 0 });
    expect(budget.reserve("fetch")).not.toBeNull();
    await containStore(STORE, budget, boom);
    expect(budget.stoppedBy).toBe("budget");
  });

  it("records deadline at the domain boundary", async () => {
    class FaultAfterExpiry extends Invocation {
      fetcher(): Fetcher {
        throw new Error("internal");
      }
    }
    const inv = new FaultAfterExpiry({ deadlineMs: 1 });
    await new Promise((r) => setTimeout(r, 10));
    const got = await inspectWithRouting(STORE, fakeNet(routes()), new Date(), { invocation: inv });
    expect(got).toMatchObject({ failed: true, cut: true });
    expect(inv.stoppedBy).toBe("deadline");
  });

  it("keeps the response incomplete and uncached through the Worker, and healthy results intact", async () => {
    const cache = installCache();
    class FaultOnDiscovery extends Invocation {
      private calls = 0;
      fetcher(base: Fetcher): Fetcher {
        // The search pipeline's own fetcher is the first; each store's discovery asks for another.
        if (++this.calls > 1 && this.expired()) throw new Error("internal");
        return super.fetcher(base);
      }
    }
    const slow: Fetcher = async (url, init) => (await new Promise((r) => setTimeout(r, 0)), fakeNet(routes())(url, init));
    vi.stubGlobal("fetch", slow);
    const r = await get(`/api/search?q=Aja&stores=${STORE}`, {}, () => {
      const inv = new FaultOnDiscovery({ deadlineMs: 1 });
      const t = Date.now();
      while (Date.now() - t < 5) {
        /* let the deadline pass before the work starts */
      }
      return inv;
    });
    expect(r.body.coverage).toMatchObject({ complete: false, stoppedBy: "deadline" });
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect(cache.puts.some((p) => p.key.includes("response-cache"))).toBe(false);
    // A healthy run is unaffected.
    const ok = await searchOnce(fakeNet(routes()));
    expect(ok.stores[0]!.status).toBe("ok");
  });
});
