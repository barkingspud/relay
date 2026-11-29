// Offline regression tests for outbound destinations, request budgets, bounded reads,
// sanitized output and caches, the Discogs credential boundary, and the Node toolchain range.
// Everything here uses synthetic hosts, fake credentials, and in-memory fetch and cache doubles.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { inspect } from "../src/inspect";
import { depthWithin, Invocation, parseBoundedJson, readBounded, REQUEST_LIMIT, STORE_CONCURRENCY } from "../src/limits";
import { checkDestination, MAX_DISCOVERY_BYTES } from "../src/net";
import { redactText, redactValue } from "../src/redact";
import { runSample } from "../src/sample";
import { CATALOG_LIMITS, searchStores, toListings, parseQuery } from "../src/search";
import type { Fetcher } from "../src/types";
import { fakeNet, fixture, PLATFORM_ROUTES, type Route, SPEC_EXAMPLE_ROUTES } from "./helpers";

const MCP = "https://records.platform.example/api/ucp/mcp";
const PROFILE = "https://relay.test/ucp/profile.json";
const STORE = "www.records.example";
const searchRoutes = (): Record<string, Route> => ({ ...PLATFORM_ROUTES, [MCP]: fixture("platform.search.json") });

// ---------- doubles ----------

/** An in-memory Cache API: counts every operation and keeps every payload written, with its headers as the real one does. */
class FakeCache {
  store = new Map<string, string>();
  headers = new Map<string, [string, string][]>();
  ops = 0;
  matched: string[] = [];
  puts: { key: string; body: string }[] = [];
  async match(req: Request): Promise<Response | undefined> {
    this.ops++;
    this.matched.push(req.url);
    const body = this.store.get(req.url);
    return body === undefined ? undefined : new Response(body, { headers: this.headers.get(req.url) ?? { "content-type": "application/json" } });
  }
  async put(req: Request, res: Response): Promise<void> {
    this.ops++;
    const body = await res.text();
    this.puts.push({ key: req.url, body });
    this.store.set(req.url, body);
    this.headers.set(req.url, [...res.headers.entries()]);
  }
}

function installCache(): FakeCache {
  const cache = new FakeCache();
  vi.stubGlobal("caches", { default: cache });
  return cache;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fetch double that records starts, in-flight count, and honours abort signals. */
function slowNet(handler: (url: string) => Response | Promise<Response>, delayMs = 2) {
  const calls: { url: string; at: number; init: RequestInit }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const f: Fetcher = async (url, init) => {
    calls.push({ url, at: Date.now(), init });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return await handler(url);
    } finally {
      inFlight--;
    }
  };
  return { f, calls, get maxInFlight() { return maxInFlight; } };
}

/** A streamed response: counts pulls and records cancellation. */
function streamed(chunks: (Uint8Array | string)[], opts: { contentLength?: number; delayMs?: number; status?: number } = {}) {
  const enc = new TextEncoder();
  const state = { pulls: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      state.pulls++;
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (i >= chunks.length) return controller.close();
      const c = chunks[i++]!;
      controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
    },
    cancel() {
      state.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.contentLength != null) headers["content-length"] = String(opts.contentLength);
  return { res: new Response(body, { status: opts.status ?? 200, headers }), state };
}

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { c: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(pending) };
};

// ---------- destination policy ----------

describe("one destination policy for every outbound request", () => {
  const blocked = [
    "http://example.com/x",
    "https://user:pw@example.com/x",
    "https://example.com:8443/x",
    "https://127.0.0.1/x",
    "https://2130706433/x", // decimal IPv4
    "https://0x7f.0.0.1/x", // hex IPv4
    "https://0177.0.0.1/x", // octal IPv4
    "https://10.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://[fd00::1]/x",
    "https://localhost/x",
    "https://localhost./x",
    "https://printer.local/x",
    "https://db.internal/x",
    "https://intranet/x",
    "not a url",
    "https://",
  ];

  it("refuses each blocked form before any request, with a bounded message", async () => {
    for (const url of blocked) {
      expect(checkDestination(url).ok, url).toBe(false);
      const net = fakeNet({});
      const f = new Invocation().fetcher(net);
      await expect(f(url, { method: "GET" }), url).rejects.toMatchObject({ kind: "destination" });
      expect(net.calls.length, url).toBe(0);
    }
  });

  it("allows public HTTPS names, including cross-origin issuers and services", () => {
    for (const url of ["https://example.com/.well-known/poppy.json", "https://auth.example.com/.well-known/oauth-authorization-server", MCP, "https://api.discogs.com/database/search?q=x"])
      expect(checkDestination(url).ok, url).toBe(true);
  });

  it("checks every redirect hop, including userinfo and ports, without contacting the target", async () => {
    for (const location of ["https://user:pw@evil.example/.well-known/poppy.json", "https://evil.example:444/.well-known/poppy.json", "https://[::1]/.well-known/poppy.json"]) {
      const net = fakeNet({ "https://example.com/.well-known/poppy.json": { status: 301, headers: { location } } });
      const r = await inspect("example.com", net);
      expect(r.steps[0]!.checks.map((c) => c.id), location).toContain("fetch.redirect.address");
      expect(net.calls.map((c) => c.url), location).toEqual(["https://example.com/.well-known/poppy.json"]);
    }
  });

  it("returns a structured failure for a malformed Location", async () => {
    const net = fakeNet({ "https://example.com/.well-known/poppy.json": { status: 301, headers: { location: "https://exa mple.com:99999/" } } });
    const r = await inspect("example.com", net);
    expect(r.verdict).toBe("not-usable");
    expect(r.steps[0]!.checks.map((c) => c.id)).toContain("fetch.redirect.invalid");
    expect(net.calls.length).toBe(1);
  });

  it("never requests a metadata-selected issuer that the policy refuses", async () => {
    const prm = { ...JSON.parse(fixture("spec-example.prm.json")), authorization_servers: ["https://127.0.0.1"] };
    const doc = { ...JSON.parse(fixture("spec-example-1.0.poppy.json")) };
    delete doc.auth.issuer;
    const net = fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/poppy.json": JSON.stringify(doc), "https://example.com/.well-known/oauth-protected-resource": JSON.stringify(prm) });
    const r = await inspect("example.com", net);
    expect(net.calls.some((c) => c.url.includes("127.0.0.1"))).toBe(false);
    expect(r.signIn?.issuer).toBeNull();
  });

  it("never posts to a catalog endpoint the policy refuses", async () => {
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.services["dev.ucp.shopping"][0].endpoint = "https://10.0.0.7/mcp";
    const net = fakeNet({ ...searchRoutes(), "https://www.records.example/.well-known/ucp": JSON.stringify(ucp) });
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(r.stores[0]!.status).toBe("no-ucp");
    expect(net.calls.some((c) => c.init.method === "POST")).toBe(false);
  });

  it("revalidates a cached catalog endpoint on reuse", async () => {
    const cache = installCache();
    const net = fakeNet(searchRoutes());
    await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    const entry = cache.puts.find((p) => p.key.includes("discovery"))!;
    // A cached endpoint with credentials in it isn't a valid record: it is never used, and the store is rediscovered.
    const poisoned = JSON.parse(entry.body);
    poisoned[STORE].mcpEndpoint = "https://user:pw@evil.example/mcp";
    cache.store.set(entry.key, JSON.stringify(poisoned));
    const net2 = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net2, profileUrl: PROFILE });
    expect(net2.calls.some((c) => c.url.includes("evil.example"))).toBe(false);
    expect(net2.calls.some((c) => c.url.endsWith("/.well-known/poppy.json"))).toBe(true);
    expect(r.stores[0]!.status).toBe("ok");
    // A cached endpoint that is well formed but refused by the policy is checked again on use and never contacted.
    const blocked = JSON.parse(entry.body);
    blocked[STORE].mcpEndpoint = "https://10.0.0.7/mcp";
    cache.store.set(entry.key, JSON.stringify(blocked));
    const net3 = fakeNet(searchRoutes());
    const r3 = await searchStores("Aja", [STORE], { fetcher: net3, profileUrl: PROFILE });
    expect(net3.calls.some((c) => c.url.includes("10.0.0.7"))).toBe(false);
    expect(net3.calls.some((c) => c.url.endsWith("/.well-known/poppy.json"))).toBe(false);
    expect(r3.stores[0]!.status).toBe("no-ucp");
  });
});

// ---------- budget, concurrency, deadline ----------

/** 11 stores whose poppy.json redirects 5 times and then 404s (6 requests each), plus one healthy store. */
function heavyNet(delayMs = 1) {
  const heavy = Array.from({ length: 11 }, (_, i) => `zz${i}.example`);
  const net = slowNet((url) => {
    const m = /^https:\/\/(zz\d+)(?:-h(\d))?\.example\/\.well-known\/poppy\.json$/.exec(url);
    if (m) {
      const hop = Number(m[2] ?? 0);
      if (hop < 5) return new Response(null, { status: 301, headers: { location: `https://${m[1]}-h${hop + 1}.example/.well-known/poppy.json` } });
      return new Response("Not found", { status: 404 });
    }
    const r = searchRoutes()[url];
    if (r === undefined) return new Response("Not found", { status: 404 });
    const route = typeof r === "string" ? { body: r } : r;
    return new Response(route.body ?? null, { status: route.status ?? 200, headers: { "content-type": "application/json", ...route.headers } });
  }, delayMs);
  return { net, stores: [STORE, ...heavy] };
}

describe("one budget per invocation", () => {
  it("never exceeds the cap with a cold cache, maximum stores and redirect chains, and keeps healthy results", async () => {
    const cache = installCache();
    const { net, stores } = heavyNet();
    const inv = new Invocation();
    const r = await searchStores("Aja", stores, { fetcher: net.f, profileUrl: PROFILE, invocation: inv });
    expect(net.calls.length + cache.ops).toBeLessThanOrEqual(REQUEST_LIMIT);
    expect(inv.used).toBe(net.calls.length + cache.ops);
    expect(r.coverage).toMatchObject({ complete: false, stoppedBy: "budget", requestLimit: REQUEST_LIMIT });
    expect(r.coverage.storesIncomplete).toBeGreaterThan(0);
    expect(r.stores.find((s) => s.store === STORE)!.status).toBe("ok");
    expect(r.listings.length).toBeGreaterThan(0);
  });

  it("holds the cap on a warm cache too, and doesn't cache an incomplete result", async () => {
    const cache = installCache();
    const { net, stores } = heavyNet();
    const first = await searchStores("Aja", stores, { fetcher: net.f, profileUrl: PROFILE, invocation: new Invocation() });
    const cutShort = first.stores.filter((st) => st.status === "incomplete").map((st) => st.store);
    expect(cutShort.length).toBeGreaterThan(0);
    const before = net.calls.length;
    const opsBefore = cache.ops;
    const inv = new Invocation();
    await searchStores("Aja", stores, { fetcher: net.f, profileUrl: PROFILE, invocation: inv });
    expect(net.calls.length - before + (cache.ops - opsBefore)).toBeLessThanOrEqual(REQUEST_LIMIT);
    const discovery = cache.puts.filter((p) => p.key.includes("discovery")).map((p) => JSON.parse(p.body));
    // Stores cut short by the budget are never stored as discovered.
    for (const d of discovery) for (const host of cutShort) expect(Object.keys(d)).not.toContain(host);
  });

  it("reserves synchronously, so concurrent branches can't overshoot", async () => {
    const net = fakeNet({});
    const inv = new Invocation({ limit: 3 });
    const f = inv.fetcher(net);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => f(`https://s${i}.example/`, { method: "GET" })));
    expect(results.filter((x) => x.status === "fulfilled").length).toBe(3);
    expect(net.calls.length).toBe(3);
    expect(inv.stoppedBy).toBe("budget");
  });

  it("keeps the sample under the cap and reports domains it couldn't inspect", async () => {
    const { net, stores } = heavyNet();
    const s = await runSample(net.f, stores, new Date(), new Invocation());
    expect(net.calls.length).toBeLessThanOrEqual(REQUEST_LIMIT);
    expect(s.coverage.complete).toBe(false);
    expect(s.coverage.domainsIncomplete).toBeGreaterThan(0);
    expect(s.domains).toBe(stores.length);
  });

  it("works on at most the configured number of stores at once", async () => {
    const { net, stores } = heavyNet(3);
    await searchStores("Aja", stores, { fetcher: net.f, profileUrl: PROFILE, invocation: new Invocation() });
    expect(net.maxInFlight).toBeLessThanOrEqual(STORE_CONCURRENCY);
    expect(net.maxInFlight).toBeGreaterThan(1);
  });

  it("starts no request after the deadline and says so", async () => {
    const { net, stores } = heavyNet(15);
    const inv = new Invocation({ deadlineMs: 60 });
    const r = await searchStores("Aja", stores, { fetcher: net.f, profileUrl: PROFILE, invocation: inv });
    for (const c of net.calls) expect(c.at).toBeLessThanOrEqual(inv.deadline);
    expect(r.coverage).toMatchObject({ complete: false, stoppedBy: "deadline" });
    expect(r.stores.some((s) => s.status === "incomplete")).toBe(true);
  });

  it("de-duplicates stores after normalizing them", async () => {
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE, "WWW.RECORDS.EXAMPLE", "https://www.records.example/some/page", "127.0.0.1"], { fetcher: net, profileUrl: PROFILE });
    expect(r.stores.map((s) => s.store)).toEqual([STORE]);
    expect(r.rejectedStores).toBe(1);
    expect(net.calls.filter((c) => c.init.method === "POST").length).toBe(1);
  });
});

describe("Worker routes", () => {
  it("refuses HEAD on work routes without doing any work", async () => {
    const spy = vi.fn(fakeNet(SPEC_EXAMPLE_ROUTES));
    vi.stubGlobal("fetch", spy);
    for (const path of ["/api/inspect?domain=example.com", "/api/search?q=Aja", "/api/sample"]) {
      const { c } = ctx();
      const res = await worker.fetch(new Request(`https://relay.test${path}`, { method: "HEAD" }), {}, c);
      expect(res.status, path).toBe(405);
      expect(res.headers.get("allow"), path).toBe("GET");
      expect(await res.text(), path).toBe("");
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("shares a cache key across equivalent requests and separates distinct ones", async () => {
    const cache = installCache();
    const spy = vi.fn(fakeNet(SPEC_EXAMPLE_ROUTES));
    vi.stubGlobal("fetch", spy);
    const get = async (path: string) => {
      const { c, settle } = ctx();
      const res = await worker.fetch(new Request(`https://relay.test${path}`), {}, c);
      await settle();
      return res;
    };
    await get("/api/inspect?domain=example.com");
    const after1 = spy.mock.calls.length;
    await get("/api/inspect?domain=EXAMPLE.com&utm_source=x");
    await get("/api/inspect?domain=https://example.com/some/page&v=9");
    expect(spy.mock.calls.length).toBe(after1);
    await get("/api/inspect?domain=example.com&fallback=0.4");
    expect(spy.mock.calls.length).toBeGreaterThan(after1);
    const keys = new Set(cache.puts.map((p) => p.key));
    expect(keys.size).toBe(2);
  });

  it("canonicalizes the store list in search cache keys", async () => {
    const cache = installCache();
    vi.stubGlobal("fetch", vi.fn(fakeNet({})));
    for (const stores of ["b.example,A.example,a.example", "a.example,b.example"]) {
      const { c, settle } = ctx();
      await worker.fetch(new Request(`https://relay.test/api/search?q=Aja&stores=${stores}`), {}, c);
      await settle();
    }
    expect(new Set(cache.puts.filter((p) => p.key.includes("/search?")).map((p) => p.key)).size).toBe(1);
  });

  it("doesn't serve responses cached under the old raw-URL keys", async () => {
    const cache = installCache();
    cache.store.set("https://relay.test/api/inspect?domain=example.com", JSON.stringify({ legacy: "LEGACY_MARKER" }));
    vi.stubGlobal("fetch", vi.fn(fakeNet(SPEC_EXAMPLE_ROUTES)));
    const { c } = ctx();
    const res = await worker.fetch(new Request("https://relay.test/api/inspect?domain=example.com"), {}, c);
    expect(await res.text()).not.toContain("LEGACY_MARKER");
  });
});

// ---------- bounded reads ----------

describe("bounded response reading", () => {
  const LIMIT = 16;
  it("reads bodies below and at the limit", async () => {
    expect(await readBounded(streamed(["0123456789"]).res, LIMIT)).toMatchObject({ ok: true, text: "0123456789", bytes: 10 });
    expect(await readBounded(streamed(["01234567", "89abcdef"]).res, LIMIT)).toMatchObject({ ok: true, bytes: 16 });
  });

  it("stops above the limit, cancels, and returns no partial text", async () => {
    const s = streamed(["01234567", "89abcdef", "X", "never read"]);
    const r = await readBounded(s.res, LIMIT);
    expect(r).toMatchObject({ ok: false, error: { kind: "too-large" } });
    expect(s.state.cancelled).toBe(true);
    expect(s.state.pulls).toBeLessThanOrEqual(4);
  });

  it("refuses a declared Content-Length over the cap without reading", async () => {
    const s = streamed(["tiny"], { contentLength: 10_000 });
    expect(await readBounded(s.res, LIMIT)).toMatchObject({ ok: false, error: { kind: "too-large" } });
    expect(s.state.pulls).toBe(0);
  });

  it("counts real bytes when Content-Length is missing or understated", async () => {
    expect(await readBounded(streamed(["0123456789abcdefXYZ"]).res, LIMIT)).toMatchObject({ ok: false });
    expect(await readBounded(streamed(["0123456789abcdefXYZ"], { contentLength: 3 }).res, LIMIT)).toMatchObject({ ok: false });
  });

  it("refuses a single oversized chunk", async () => {
    const s = streamed([new Uint8Array(LIMIT * 4)]);
    expect(await readBounded(s.res, LIMIT)).toMatchObject({ ok: false, error: { kind: "too-large" } });
    expect(s.state.cancelled).toBe(true);
  });

  it("decodes multibyte characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("é✓");
    const r = await readBounded(streamed([bytes.slice(0, 1), bytes.slice(1, 3), bytes.slice(3)]).res, LIMIT);
    expect(r).toMatchObject({ ok: true, text: "é✓" });
  });

  it("stops a slow stream when the signal fires", async () => {
    const s = streamed(["a", "b", "c", "d", "e"], { delayMs: 30 });
    const r = await readBounded(s.res, LIMIT, AbortSignal.timeout(40));
    expect(r).toMatchObject({ ok: false, error: { kind: "deadline" } });
    expect(s.state.cancelled).toBe(true);
  });

  it("refuses JSON nested too deeply, without recursion", () => {
    const deep = "[".repeat(5000) + "]".repeat(5000);
    expect(parseBoundedJson(deep).ok).toBe(false);
    expect(parseBoundedJson('{"a":[1,{"b":2}]}').ok).toBe(true);
    expect(depthWithin(JSON.parse(deep), 64)).toBe(false);
    expect(redactValue(JSON.parse(deep))).toBe("[omitted: nested too deeply]");
  });

  it("treats an oversized discovery document as a failed fetch, never a partial one", async () => {
    const huge = JSON.stringify({ ...JSON.parse(fixture("spec-example-1.0.poppy.json")), pad: "x".repeat(MAX_DISCOVERY_BYTES) });
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/poppy.json": huge }));
    expect(r.verdict).toBe("error");
    expect(r.steps[0]!.checks.map((c) => c.id)).toContain("fetch.network");
  });

  it("isolates an oversized catalog response to its store", async () => {
    const big = { ...searchRoutes(), [MCP]: "x".repeat(3 * 1024 * 1024) };
    const other = "other.example";
    const otherRoutes: Record<string, Route> = {};
    for (const [k, v] of Object.entries(searchRoutes())) otherRoutes[k.replace("www.records.example", other).replace("records.platform.example", "other-platform.example")] = typeof v === "string" ? v.replaceAll("www.records.example", other).replaceAll("records.platform.example", "other-platform.example") : v;
    const r = await searchStores("Aja", [STORE, other], { fetcher: fakeNet({ ...big, ...otherRoutes }), profileUrl: PROFILE });
    expect(r.stores.find((s) => s.store === STORE)).toMatchObject({ status: "error" });
    expect(r.stores.find((s) => s.store === other)).toMatchObject({ status: "ok" });
    expect(r.listings.every((l) => l.store === other)).toBe(true);
    expect(r.listings.length).toBeGreaterThan(0);
  });

  it("caps products and variants processed from one catalog response", () => {
    const products = Array.from({ length: 500 }, (_, i) => ({
      id: `p${i}`,
      title: "Steely Dan - Aja [Vinyl]",
      variants: Array.from({ length: 1000 }, (_, j) => ({ id: `v${j}`, title: "Vinyl LP", price: { amount: 2000 + j, currency: "USD" } })),
    }));
    const out = toListings({ products }, "s", "S", parseQuery("Aja"));
    expect(out.length).toBe(CATALOG_LIMITS.products);
  });
});

// ---------- sanitized output and caches ----------

describe("sanitized reports and caches", () => {
  const MARKERS = ["MARKER_NESTED", "MARKER_D", "MARKER_P", "MARKER_Q", "MARKER_DP", "MARKER_DQ", "MARKER_QI", "MARKER_EMBED", "MARKER_PW", "MARKER_QS", "MARKER_ERR", "MARKER_UCPMSG", "MARKER_KEY", "MARKER_SECRET"];
  const absent = (text: string) => {
    for (const m of MARKERS) expect(text, m).not.toContain(m);
  };

  it("keeps markers out of an inspector report and keeps safe context", async () => {
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.extra = {
      list: [{ secret: ["MARKER_NESTED"] }],
      jwk: { kty: "RSA", n: "public-modulus", e: "AQAB", d: "MARKER_D", p: "MARKER_P", q: "MARKER_Q", dp: "MARKER_DP", dq: "MARKER_DQ", qi: "MARKER_QI" },
      note: JSON.stringify({ access_token: "MARKER_EMBED" }),
    };
    const r = await inspect(STORE, fakeNet({ ...PLATFORM_ROUTES, "https://www.records.example/.well-known/ucp": JSON.stringify(ucp) }), new Date(), { fallback04: true });
    const text = JSON.stringify(r);
    absent(text);
    expect(text).toContain("public-modulus");
    expect(text).toContain("records.platform.example");
  });

  it("cleans Location headers and doesn't echo rejected input", async () => {
    const net = fakeNet({ "https://example.com/.well-known/poppy.json": { status: 302, headers: { location: "https://user:MARKER_PW@example.com/.well-known/poppy.json?token=MARKER_QS#frag" } } });
    const r = await inspect("example.com", net);
    absent(JSON.stringify(r));
    expect(r.steps[0]!.exchanges[0]!.headers.location).toContain("https://example.com/.well-known/poppy.json");
    const rejected = await inspect("https://admin:MARKER_PW@example.com", fakeNet({}));
    expect(rejected.input).toBe("");
    absent(JSON.stringify(rejected));
  });

  it("keeps upstream error text and credentials out of search responses and every cache write", async () => {
    const cache = installCache();
    const errNet = fakeNet({
      ...PLATFORM_ROUTES,
      [MCP]: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "MARKER_ERR failed", data: { detail: "MARKER_ERR" } } }),
    });
    const r1 = await searchStores("Aja", [STORE], { fetcher: errNet, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expect(r1.stores[0]).toMatchObject({ status: "error" });
    expect(r1.stores[0]!.note).toContain("-32000");
    absent(JSON.stringify(r1));

    const ucpErr = { jsonrpc: "2.0", id: 1, result: { structuredContent: { ucp: { status: "error" }, messages: [{ code: "bad_request", content: "MARKER_UCPMSG" }] } } };
    const r2 = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: JSON.stringify(ucpErr) }), profileUrl: PROFILE });
    absent(JSON.stringify(r2));
    expect(r2.stores[0]!.note).toBe("UCP error: bad_request");

    const okNet = fakeNet({
      ...searchRoutes(),
      "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3": JSON.stringify({ results: [{ id: 1234567, title: "Steely Dan - Aja" }] }),
    });
    const r3 = await searchStores("Aja under $40", [STORE], { fetcher: okNet, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    absent(JSON.stringify(r3));
    expect(r3.listings.some((l) => l.discogs?.releaseId === 1234567)).toBe(true);
    for (const p of cache.puts) absent(p.body);
    expect(cache.puts.length).toBeGreaterThan(0);
    // The discovery cache keeps routing records, not traces.
    const discovery = cache.puts.find((p) => p.key.includes("discovery"))!;
    expect(discovery.body).not.toContain("exchanges");
  });

  it("redacts nested arrays, embedded JSON, and private JWK members, and keeps endpoints", () => {
    const out = redactText(
      JSON.stringify({
        client_secret: ["MARKER_NESTED"],
        keys: [{ kty: "RSA", n: "pub", d: "MARKER_D", p: "MARKER_P", q: "MARKER_Q", dp: "MARKER_DP", dq: "MARKER_DQ", qi: "MARKER_QI", oth: [{ r: "x" }] }],
        content: [{ type: "text", text: JSON.stringify({ refresh_token: "MARKER_EMBED" }) }],
        token_endpoint: "https://auth.example.com/oauth/token",
      }),
    );
    absent(out);
    expect(out).toContain("https://auth.example.com/oauth/token");
    expect(out).toContain("pub");
  });

  it("ignores discovery cached under the old namespace", async () => {
    const cache = installCache();
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent(`discovery:v2:${STORE}`)}`, JSON.stringify({ [STORE]: { headline: "LEGACY_MARKER" } }));
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet(searchRoutes()), profileUrl: PROFILE });
    expect(JSON.stringify(r)).not.toContain("LEGACY_MARKER");
    expect(cache.matched.some((k) => k.includes("discovery%3Av2"))).toBe(false);
  });
});

// ---------- Discogs credential boundary ----------

describe("Discogs credentials", () => {
  const LOOKUP = "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3";
  // The fixture's first listing has no barcode and an exact title, so Relay looks it up by artist and
  // title before it reaches the barcode. That earlier lookup is given an explicit no-match answer here.
  const TITLE_LOOKUP = "https://api.discogs.com/database/search?artist=Steely+Dan&release_title=Aja&type=release&format=Vinyl&per_page=3";
  const discogsRoutes = (lookup: Route): Record<string, Route> => ({ ...searchRoutes(), [TITLE_LOOKUP]: JSON.stringify({ results: [] }), [LOOKUP]: lookup });
  const discogsCalls = (net: ReturnType<typeof fakeNet>) => net.calls.filter((c) => c.url.startsWith("https://api.discogs.com/"));
  /** Exactly one request to the barcode lookup, it is the last Discogs request, and every Discogs request is manual-redirect. */
  const expectStopsAtLookup = (net: ReturnType<typeof fakeNet>) => {
    const calls = discogsCalls(net);
    expect(calls.filter((c) => c.url === LOOKUP)).toHaveLength(1);
    expect(calls.map((c) => c.url)).toEqual([TITLE_LOOKUP, LOOKUP]);
    expect(calls.at(-1)!.url).toBe(LOOKUP);
    for (const c of calls) expect(c.init.redirect).toBe("manual");
  };

  // An extra listing that ranks after the barcode listing (inexact title, under the price cap, in stock)
  // and carries its own barcode, so it needs a distinct Discogs lookup nobody has made yet. Nothing but
  // the redirect or 429 stop rule can keep that lookup from being sent: it isn't a duplicate, nothing is
  // cached (no Cache API in these tests), its data is valid, and the request budget and lookup allowance
  // (3 of 6) have room.
  const EXTRA_BARCODE = "081227979515";
  const EXTRA_LOOKUP = `https://api.discogs.com/database/search?barcode=${EXTRA_BARCODE}&type=release&per_page=3`;
  const searchWithExtraListing = (): string => {
    const doc = JSON.parse(fixture("platform.search.json")) as { result: { structuredContent: { products: unknown[] } } };
    doc.result.structuredContent.products.push({
      id: "gid://shop/Product/5",
      title: "Steely Dan - Aja (2023 Remaster)",
      description: { plain: "Sealed. Analog remaster." },
      url: "https://www.records.example/products/steely-dan-aja-2023",
      price_range: { min: { amount: 3900, currency: "USD" }, max: { amount: 3900, currency: "USD" } },
      variants: [{ id: "gid://shop/ProductVariant/51", title: "Default Title", price: { amount: 3900, currency: "USD" }, availability: { available: true }, sku: "RMST-2023", barcodes: [{ value: EXTRA_BARCODE }] }],
    });
    return JSON.stringify(doc);
  };
  const extraRoutes = (lookup: Route): Record<string, Route> => ({ ...discogsRoutes(lookup), [MCP]: searchWithExtraListing(), [EXTRA_LOOKUP]: JSON.stringify({ results: [] }) });

  it("treats a redirect as a failed lookup: one request, nothing to the redirect target, fallback kept", async () => {
    const net = fakeNet(discogsRoutes({ status: 302, headers: { location: "https://collector.example/steal" } }));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expectStopsAtLookup(net);
    expect(net.calls.some((c) => c.url.includes("collector.example"))).toBe(false);
    const ex = r.discogs.exchanges.filter((e) => e.url === LOOKUP);
    expect(ex).toHaveLength(1);
    expect(ex[0]!.status).toBe(302);
    expect(ex[0]!.error).toMatch(/redirect/);
    expect(r.listings.every((l) => l.discogs?.how === "search-link")).toBe(true);
    expect(r.listings.every((l) => l.discogs?.url.startsWith("https://www.discogs.com/search"))).toBe(true);
    expect(r.discogs.note).toMatch(/redirect/);
    const text = JSON.stringify(r);
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
    expect(text).not.toContain("collector.example");
  });

  it("keeps the rate-limit behaviour: stops after a 429 and links to searches", async () => {
    const net = fakeNet(discogsRoutes({ status: 429, body: "slow down MARKER_ERR", headers: { "x-discogs-ratelimit-remaining": "0" } }));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expectStopsAtLookup(net);
    const ex = r.discogs.exchanges.filter((e) => e.url === LOOKUP);
    expect(ex).toHaveLength(1);
    expect(ex[0]!.status).toBe(429);
    expect(ex[0]!.headers["x-discogs-ratelimit-remaining"]).toBe("0");
    expect(r.discogs.note).toMatch(/rate-limiting/);
    expect(r.listings.every((l) => l.discogs?.how === "search-link")).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toContain("MARKER_ERR");
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
  });

  it("refuses an oversized Discogs body as a failed lookup", async () => {
    const net = fakeNet(discogsRoutes(JSON.stringify({ results: [{ id: 1, title: "x".repeat(400 * 1024) }] })));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expect(discogsCalls(net).filter((c) => c.url === LOOKUP)).toHaveLength(1);
    expect(r.listings.every((l) => l.discogs?.how === "search-link")).toBe(true);
    const ex = r.discogs.exchanges.filter((e) => e.url === LOOKUP);
    expect(ex).toHaveLength(1);
    expect(ex[0]!.error).toMatch(/larger than/);
    const text = JSON.stringify(r);
    expect(text).not.toContain("x".repeat(1024));
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
  });

  it("positive control: without a redirect or 429, the extra listing's distinct lookup is sent after the barcode lookup", async () => {
    const net = fakeNet(extraRoutes(JSON.stringify({ results: [] })));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    const extra = r.listings.find((l) => l.productId === "gid://shop/Product/5");
    expect(extra?.barcodes).toEqual([EXTRA_BARCODE]);
    expect(r.listings.indexOf(extra!)).toBeGreaterThan(r.listings.findIndex((l) => l.barcodes.includes("076732100614")));
    const calls = discogsCalls(net);
    expect(calls.map((c) => c.url)).toEqual([TITLE_LOOKUP, LOOKUP, EXTRA_LOOKUP]);
    for (const c of calls) expect(c.init.redirect).toBe("manual");
    expect(r.discogs.exchanges.filter((e) => e.url === EXTRA_LOOKUP)).toHaveLength(1);
    expect(r.coverage.complete).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
  });

  it("sends no later, previously unseen lookup after a redirect", async () => {
    const net = fakeNet(extraRoutes({ status: 302, headers: { location: "https://collector.example/steal" } }));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expect(r.listings.some((l) => l.productId === "gid://shop/Product/5")).toBe(true);
    expectStopsAtLookup(net);
    expect(net.calls.some((c) => c.url === EXTRA_LOOKUP)).toBe(false);
    expect(net.calls.some((c) => c.url.includes("collector.example"))).toBe(false);
    expect(r.discogs.exchanges.filter((e) => e.url === EXTRA_LOOKUP)).toHaveLength(0);
    expect(r.listings.every((l) => l.discogs?.how === "search-link")).toBe(true);
    expect(r.discogs.note).toMatch(/redirect/);
    const text = JSON.stringify(r);
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
    expect(text).not.toContain("collector.example");
  });

  it("sends no later, previously unseen lookup after a 429", async () => {
    const net = fakeNet(extraRoutes({ status: 429, body: "slow down MARKER_ERR", headers: { "x-discogs-ratelimit-remaining": "0" } }));
    const r = await searchStores("Aja under $40", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "MARKER_KEY", secret: "MARKER_SECRET" } });
    expect(r.listings.some((l) => l.productId === "gid://shop/Product/5")).toBe(true);
    expectStopsAtLookup(net);
    expect(net.calls.some((c) => c.url === EXTRA_LOOKUP)).toBe(false);
    expect(r.discogs.exchanges.filter((e) => e.url === EXTRA_LOOKUP)).toHaveLength(0);
    expect(r.listings.every((l) => l.discogs?.how === "search-link")).toBe(true);
    expect(r.discogs.note).toMatch(/rate-limiting/);
    const text = JSON.stringify(r);
    expect(text).not.toContain("MARKER_ERR");
    expect(text).not.toContain("MARKER_KEY");
    expect(text).not.toContain("MARKER_SECRET");
  });
});

// ---------- toolchain ----------

describe("supported Node range", () => {
  it("is the same in package.json and the lockfile root, with 22.12.0 as the minimum", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    expect(pkg.engines.node).toBe("^22.12.0 || ^24.0.0 || >=26.0.0");
    expect(lock.packages[""].engines.node).toBe(pkg.engines.node);
    for (const tool of ["wrangler", "miniflare", "vitest"]) expect(lock.packages[`node_modules/${tool}`].engines.node, tool).toMatch(/22\.12\.0/);
  });
});
