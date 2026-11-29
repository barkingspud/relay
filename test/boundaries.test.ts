// Boundary tests through the Worker handler and the search pipeline: one completion result for the
// response, the page, and the caches; waits bounded by the request deadline; typed upstream
// timeouts; processing bounded after streaming; what reaches public output and all three caches;
// catalog eligibility from the full capability list; and Unicode-safe truncation.
// Everything here uses synthetic hosts, fake credentials, and in-memory fetch and cache doubles.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheKey, createHandler } from "../src/index";
import { inspect } from "../src/inspect";
import { Invocation, readBounded, REQUEST_LIMIT } from "../src/limits";
import { sanitizeText, sliceUnits } from "../src/redact";
import { runSample, SAMPLE_DOMAINS } from "../src/sample";
import { CATALOG_LIMITS, descText, discogsSearchLink, parseQuery, searchStores, toListings } from "../src/search";
import type { Fetcher } from "../src/types";
import { fakeNet, fixture, PLATFORM_ROUTES, type Route } from "./helpers";

const MCP = "https://records.platform.example/api/ucp/mcp";
const STORE = "www.records.example";
const PROFILE = "https://relay.test/ucp/profile.json";
const UCP_URL = `https://${STORE}/.well-known/ucp`;
const POPPY_URL = `https://${STORE}/.well-known/poppy.json`;
const BARCODE_LOOKUP = "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3";
const TITLE_LOOKUP = "https://api.discogs.com/database/search?artist=Steely+Dan&release_title=Aja&type=release&format=Vinyl&per_page=3";
const CATALOG_SEARCH = "dev.ucp.shopping.catalog.search";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const searchRoutes = (): Record<string, Route> => ({ ...PLATFORM_ROUTES, [MCP]: fixture("platform.search.json") });
const json = (v: unknown) => JSON.stringify(v);

/** The platform fixtures moved to another store and platform host. */
function routesFor(host: string, platform: string, base: Record<string, Route> = searchRoutes()): Record<string, Route> {
  const out: Record<string, Route> = {};
  const move = (s: string) => s.replaceAll(STORE, host).replaceAll("records.platform.example", platform);
  for (const [k, v] of Object.entries(base)) out[move(k)] = typeof v === "string" ? move(v) : v;
  return out;
}

// ---------- doubles ----------

type Delay = number | "never" | undefined;

/**
 * An in-memory Cache API that keeps headers as the real one does, counts every operation, and
 * records every key and payload written. `delay` can hold an operation for a while or forever;
 * with `failLate`, a held operation rejects when it finally settles.
 */
class FakeCache {
  store = new Map<string, { body: string; headers: [string, string][] }>();
  ops = 0;
  matched: string[] = [];
  puts: { key: string; body: string; headers: Headers }[] = [];
  constructor(
    private readonly delay: (op: "match" | "put", url: string) => Delay = () => undefined,
    private readonly failLate = false,
  ) {}
  private async hold(op: "match" | "put", url: string): Promise<void> {
    const d = this.delay(op, url);
    if (d === "never") return new Promise<never>(() => {});
    if (typeof d === "number") await new Promise((r) => setTimeout(r, d));
    if (d !== undefined && this.failLate) throw new Error("late cache failure");
  }
  async match(req: Request): Promise<Response | undefined> {
    this.ops++;
    this.matched.push(req.url);
    await this.hold("match", req.url);
    const e = this.store.get(req.url);
    return e ? new Response(e.body, { headers: e.headers }) : undefined;
  }
  async put(req: Request, res: Response): Promise<void> {
    this.ops++;
    const body = await res.text();
    this.puts.push({ key: req.url, body, headers: res.headers });
    await this.hold("put", req.url);
    this.store.set(req.url, { body, headers: [...res.headers.entries()] });
  }
}

function installCache(cache = new FakeCache()): FakeCache {
  vi.stubGlobal("caches", { default: cache });
  return cache;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { c: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext, settle: () => Promise.all(pending) };
};

/** The real handler, with the invocation each request gets kept for inspection. */
function worker(make: () => Invocation = () => new Invocation()) {
  const made: Invocation[] = [];
  const h = createHandler({ invocation: () => {
    const inv = make();
    made.push(inv);
    return inv;
  } });
  return {
    h,
    get inv(): Invocation {
      return made[made.length - 1]!;
    },
  };
}

async function get(h: ReturnType<typeof createHandler>, path: string, env: Record<string, string> = {}) {
  const { c, settle } = ctx();
  const res = await h.fetch(new Request(`https://relay.test${path}`), env, c);
  const text = await res.text();
  await settle();
  return { res, text, body: JSON.parse(text) as Record<string, any> };
}

/** 11 stores whose poppy.json redirects 5 times and then 404s, plus the healthy store. */
function heavyNet(): { f: Fetcher; calls: string[]; stores: string[] } {
  const heavy = Array.from({ length: 11 }, (_, i) => `zz${i}.example`);
  const calls: string[] = [];
  const healthy = fakeNet(searchRoutes());
  const f: Fetcher = async (url, init) => {
    calls.push(url);
    const m = /^https:\/\/(zz\d+)(?:-h(\d))?\.example\/\.well-known\/poppy\.json$/.exec(url);
    if (m) {
      const hop = Number(m[2] ?? 0);
      return hop < 5 ? new Response(null, { status: 301, headers: { location: `https://${m[1]}-h${hop + 1}.example/.well-known/poppy.json` } }) : new Response("Not found", { status: 404 });
    }
    return healthy(url, init);
  };
  return { f, calls, stores: [STORE, ...heavy] };
}

/** A 200 response whose body never delivers a byte. */
const stalled = () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), { headers: { "content-type": "application/json" } });

// ---------- completion, coverage, and caching ----------

describe("one completion result per response", () => {
  it("keeps every counted operation under the cap through the Worker, cold and warm, reserving before each one", async () => {
    const cache = installCache();
    const net = heavyNet();
    const w = worker();
    const usedAtStart: number[] = [];
    vi.stubGlobal("fetch", (async (url, init) => {
      usedAtStart.push(w.inv.used);
      return net.f(url, init);
    }) as Fetcher);
    for (const round of ["cold", "warm"]) {
      const callsBefore = net.calls.length;
      const opsBefore = cache.ops;
      const firstCall = usedAtStart.length;
      const { res, body } = await get(w.h, `/api/search?q=Aja&stores=${net.stores.join(",")}`);
      const counted = net.calls.length - callsBefore + (cache.ops - opsBefore);
      expect(counted, round).toBeLessThanOrEqual(REQUEST_LIMIT);
      expect(w.inv.used, round).toBe(counted);
      // Each request had its slot reserved before it started: the count rises before every call.
      const seen = usedAtStart.slice(firstCall);
      for (let i = 1; i < seen.length; i++) expect(seen[i]!, round).toBeGreaterThan(seen[i - 1]!);
      expect(Math.max(...seen), round).toBeLessThanOrEqual(REQUEST_LIMIT);
      expect(body.coverage).toMatchObject({ complete: false, stoppedBy: "budget" });
      expect(res.headers.get("cache-control"), round).toBe("no-store");
      expect(body.stores.find((s: { store: string }) => s.store === STORE).status, round).toBe("ok");
      expect(body.listings.length, round).toBeGreaterThan(0);
    }
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(false);
  });

  it("at 45 of 46, refuses the Discogs lookup it can't afford, says so, and caches nothing incomplete", async () => {
    const cache = installCache();
    const gate: number[] = [];
    let pad = true;
    const w = worker(() => {
      const inv = new Invocation();
      const exhausted = inv.exhausted.bind(inv);
      inv.exhausted = (extra = 0) => {
        gate.push(inv.used);
        return exhausted(extra);
      };
      return inv;
    });
    const net = fakeNet({ ...searchRoutes(), [TITLE_LOOKUP]: json({ results: [] }), [BARCODE_LOOKUP]: json({ results: [{ id: 1234567, title: "Steely Dan - Aja" }] }) });
    vi.stubGlobal("fetch", (async (url, init) => {
      const res = await net(url, init);
      // Use up the budget so that, after the discovery write and the Discogs cache read, 45 of 46 are spent.
      if (pad && url === MCP) w.inv.used = REQUEST_LIMIT - 3;
      return res;
    }) as Fetcher);
    const env = { DISCOGS_CONSUMER_KEY: "MARKER_KEY", DISCOGS_CONSUMER_SECRET: "MARKER_SECRET" };

    const refused = await get(w.h, `/api/search?q=${encodeURIComponent("Aja under $40")}&stores=${STORE}`, env);
    expect(gate[0]).toBe(REQUEST_LIMIT - 1);
    expect(net.calls.some((c) => c.url.startsWith("https://api.discogs.com"))).toBe(false);
    expect(refused.body.discogs).toMatchObject({ enabled: true, complete: false });
    expect(refused.body.discogs.note).toMatch(/ran out of outbound requests or time/);
    expect(refused.body.coverage).toMatchObject({ complete: false, stoppedBy: "budget", storesIncomplete: 0, enrichmentIncomplete: true });
    expect(refused.res.headers.get("cache-control")).toBe("no-store");
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(false);
    expect(refused.body.listings.length).toBeGreaterThan(0);
    expect(refused.body.listings.every((l: { discogs: { how: string } }) => l.discogs.how === "search-link")).toBe(true);

    // Positive control: with the budget available, the same lookup is made and the result is cached.
    pad = false;
    gate.length = 0;
    const ok = await get(w.h, `/api/search?q=${encodeURIComponent("Aja under $40")}&stores=${STORE}`, env);
    expect(gate[0]).toBeLessThan(REQUEST_LIMIT - 1);
    expect(net.calls.some((c) => c.url === BARCODE_LOOKUP)).toBe(true);
    expect(ok.body.discogs.complete).toBe(true);
    expect(ok.body.coverage).toMatchObject({ complete: true, stoppedBy: null, enrichmentIncomplete: false });
    expect(ok.res.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
    expect(ok.res.headers.get("x-relay-cache")).toBe("miss");
    const stored = cache.puts.find((p) => p.key.includes("/search?"))!;
    expect(stored.headers.get("x-relay-complete")).toBe("1");

    // A complete response is then served from the cache, with no new work.
    const callsBefore = net.calls.length;
    const hit = await get(w.h, `/api/search?q=${encodeURIComponent("Aja under $40")}&stores=${STORE}`, env);
    expect(hit.res.headers.get("x-relay-cache")).toBe("hit");
    expect(net.calls.length).toBe(callsBefore);

    // A cached response without the completion mark is never served.
    cache.store.set(stored.key, { body: json({ marker: "UNMARKED_MARKER" }), headers: [["content-type", "application/json"]] });
    const unmarked = await get(w.h, `/api/search?q=${encodeURIComponent("Aja under $40")}&stores=${STORE}`, env);
    expect(unmarked.text).not.toContain("UNMARKED_MARKER");
    expect(unmarked.res.headers.get("x-relay-cache")).toBe("miss");
  });

  it("marks incomplete inspect and sample responses no-store, and complete ones cacheable", async () => {
    installCache();
    vi.stubGlobal("fetch", fakeNet(PLATFORM_ROUTES));
    const tiny = worker(() => new Invocation({ limit: 2 }));
    const cut = await get(tiny.h, `/api/inspect?domain=${STORE}`);
    expect(cut.body.coverage.complete).toBe(false);
    expect(cut.res.headers.get("cache-control")).toBe("no-store");
    const sample = await get(tiny.h, "/api/sample");
    expect(sample.body.coverage).toMatchObject({ complete: false });
    expect(sample.body.coverage.domainsIncomplete).toBeGreaterThan(0);
    expect(sample.res.headers.get("cache-control")).toBe("no-store");

    const roomy = worker();
    const full = await get(roomy.h, `/api/inspect?domain=${STORE}`);
    expect(full.body.coverage.complete).toBe(true);
    expect(full.res.headers.get("cache-control")).toMatch(/^public/);
  });
});

describe("waits bounded by the request's deadline", () => {
  const deadlineMs = 80;
  const slack = 400;
  const path = `/api/search?q=Aja&stores=${STORE}`;

  it("doesn't wait past the deadline for an outer cache read that never settles, and does no work after it", async () => {
    installCache(new FakeCache((op, url) => (op === "match" && url.includes("response-cache") ? "never" : undefined)));
    const net = fakeNet(searchRoutes());
    vi.stubGlobal("fetch", net);
    const w = worker(() => new Invocation({ deadlineMs }));
    const started = Date.now();
    const { res, body } = await get(w.h, path);
    expect(Date.now() - started).toBeLessThan(deadlineMs + slack);
    expect(net.calls).toHaveLength(0);
    expect(body.coverage).toMatchObject({ complete: false, stoppedBy: "deadline" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("ignores a cached response that arrives after the deadline", async () => {
    const cache = installCache(new FakeCache((op, url) => (op === "match" && url.includes("response-cache") ? 200 : undefined)));
    const key = cacheKey(new URL(`https://relay.test${path}`), "search", { q: "Aja", stores: STORE, invalid: "0" }).url;
    cache.store.set(key, { body: json({ marker: "LATE_MARKER" }), headers: [["content-type", "application/json"], ["x-relay-complete", "1"]] });
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker(() => new Invocation({ deadlineMs }));
    const { text } = await get(w.h, path);
    expect(text).not.toContain("LATE_MARKER");
    await new Promise((r) => setTimeout(r, 250));
  });

  it("absorbs cache operations that fail after the deadline, without unhandled rejections", async () => {
    installCache(new FakeCache(() => 150, true));
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker(() => new Invocation({ deadlineMs }));
    const started = Date.now();
    const { body } = await get(w.h, path);
    expect(Date.now() - started).toBeLessThan(deadlineMs + slack);
    expect(body.coverage.complete).toBe(false);
    // Let the late rejections fire inside this test, so an unhandled one would fail it.
    await new Promise((r) => setTimeout(r, 300));
  });

  it("bounds an inner cache read that never settles", async () => {
    installCache(new FakeCache((op, url) => (op === "match" && url.startsWith("https://cache.relay.internal/") ? "never" : undefined)));
    const net = fakeNet(searchRoutes());
    vi.stubGlobal("fetch", net);
    const w = worker(() => new Invocation({ deadlineMs }));
    const started = Date.now();
    const { body } = await get(w.h, path);
    expect(Date.now() - started).toBeLessThan(deadlineMs + slack);
    expect(net.calls).toHaveLength(0);
    expect(body.coverage.complete).toBe(false);
  });

  it("bounds an inner cache write that never settles, and keeps the results already found", async () => {
    const cache = installCache(new FakeCache((op, url) => (op === "put" && url.startsWith("https://cache.relay.internal/") ? "never" : undefined)));
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker(() => new Invocation({ deadlineMs: 300 }));
    const started = Date.now();
    const { res, body } = await get(w.h, path);
    expect(Date.now() - started).toBeLessThan(300 + slack);
    expect(body.listings.length).toBeGreaterThan(0);
    expect(cache.puts.some((p) => p.key.includes("discovery"))).toBe(true);
    // The deadline passed while the write was pending, so the response says so and isn't cached.
    expect(body.coverage.complete).toBe(false);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("doesn't wait for a body cancellation that never settles", async () => {
    const neverCancels = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("0123456789"));
          },
          cancel: () => new Promise<void>(() => {}),
        }),
      );
    const started = Date.now();
    expect(await readBounded(neverCancels(), 4)).toMatchObject({ ok: false, error: { kind: "too-large" } });
    const slow = new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}), cancel: () => new Promise<void>(() => {}) }));
    expect(await readBounded(slow, 1024, { upstream: AbortSignal.timeout(30) })).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("an upstream's own timeout is not a limit of Relay's", () => {
  const SLOW = "slow.example";
  const net = (): Fetcher => {
    const healthy = fakeNet(searchRoutes());
    return async (url, init) => (url === `https://${SLOW}/.well-known/poppy.json` ? stalled() : healthy(url, init));
  };

  it("reports a store whose discovery body times out as that store's failure, with complete coverage", async () => {
    vi.stubGlobal("fetch", net());
    const w = worker(() => new Invocation({ upstreamTimeoutMs: 40 }));
    const { res, body } = await get(w.h, `/api/search?q=Aja&stores=${SLOW},${STORE}`);
    const slow = body.stores.find((s: { store: string }) => s.store === SLOW);
    expect(slow.status).toBe("error");
    expect(body.stores.find((s: { store: string }) => s.store === STORE).status).toBe("ok");
    expect(body.listings.length).toBeGreaterThan(0);
    expect(body.coverage).toMatchObject({ complete: true, stoppedBy: null, storesIncomplete: 0 });
    expect(res.headers.get("cache-control")).toMatch(/^public/);

    const inspected = await get(w.h, `/api/inspect?domain=${SLOW}`);
    expect(inspected.body.steps[0].exchanges[0].outcome).toBe("timeout");
    expect(inspected.body.coverage).toMatchObject({ complete: true, stoppedBy: null });
  });

  it("accounts for every sample domain when one times out on its own", async () => {
    const s = await runSample(net(), [SLOW, STORE], new Date(), new Invocation({ upstreamTimeoutMs: 40 }));
    expect(s.coverage).toMatchObject({ complete: true, domainsIncomplete: 0 });
    expect(s.domains).toBe(2);
    expect(s.verdicts.error).toBe(1);
  });

  it("reports the request's own deadline as a deadline, separately", async () => {
    const inv = new Invocation({ deadlineMs: 40 });
    const r = await inspect(SLOW, net(), new Date(), { invocation: inv });
    expect(r.steps[0]!.exchanges[0]!.outcome).toBe("deadline");
    expect(inv.coverage()).toMatchObject({ complete: false, stoppedBy: "deadline" });
    const s = await searchStores("Aja", [SLOW], { fetcher: net(), profileUrl: PROFILE, invocation: new Invocation({ deadlineMs: 40 }) });
    expect(s.stores[0]!.status).toBe("incomplete");
  });
});

// ---------- bounded processing after streaming ----------

describe("bounded processing of accepted bodies", () => {
  it("refuses over-deep discovery JSON before parsing or formatting it, and shows only a summary", async () => {
    const deep = `${'{"a":'.repeat(80)}"MARKER_DEEP"${"}".repeat(80)}`;
    const parse = vi.spyOn(JSON, "parse");
    const r = await inspect("example.com", fakeNet({ "https://example.com/.well-known/poppy.json": deep }));
    expect(parse.mock.calls.some(([t]) => t === deep)).toBe(false);
    parse.mockRestore();
    const ex = r.steps[0]!.exchanges[0]!;
    expect(ex.body).toMatch(/nested more deeply/);
    expect(ex.body!.length).toBeLessThan(200);
    expect(r.verdict).toBe("not-usable");
    expect(r.steps[0]!.checks.map((c) => c.id)).toContain("fetch.json");
    expect(json(r)).not.toContain("MARKER_DEEP");

    // Positive control: a shallow document is parsed, shown, and used.
    const ok = await inspect(STORE, fakeNet(PLATFORM_ROUTES), new Date(), { fallback04: true });
    expect(ok.steps[0]!.exchanges[0]!.body).toContain('"protocol_version"');
    expect(ok.verdict).toBe("usable");
  });

  it("treats an over-deep catalog response as that store's failure", async () => {
    const deep = `${'{"a":'.repeat(80)}"MARKER_DEEP"${"}".repeat(80)}`;
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: deep }), profileUrl: PROFILE });
    expect(r.stores[0]!.status).toBe("error");
    expect(json(r)).not.toContain("MARKER_DEEP");
  });

  it("shows formatted bodies up to a fixed size, built incrementally", async () => {
    const doc = { ...JSON.parse(fixture("platform-0.4.poppy.json")), pad: Array.from({ length: 5000 }, (_, i) => `entry-${i}`) };
    const r = await inspect(STORE, fakeNet({ ...PLATFORM_ROUTES, [POPPY_URL]: json(doc) }), new Date(), { fallback04: true });
    const body = r.steps[0]!.exchanges[0]!.body!;
    expect(body.length).toBeLessThan(6100);
    expect(body).toMatch(/the rest is not shown/);
    expect(r.verdict).toBe("usable");
  });

  it("caps each description field before joining and stripping HTML", () => {
    // Unclosed tags make tag stripping quadratic in its input, so uncapped input this size would not finish.
    const started = Date.now();
    const out = descText({ plain: "x".repeat(1_000_000), text: "y".repeat(1_000_000), html: "<".repeat(200_000), markdown: "z".repeat(1_000_000) });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.length).toBeLessThanOrEqual(CATALOG_LIMITS.descriptionChars);
    expect(descText("<".repeat(200_000)).length).toBeLessThanOrEqual(CATALOG_LIMITS.descriptionChars);
    // Ordinary descriptions are unchanged.
    const normal = descText({ plain: "Media: VG+", html: "<p>Sleeve: <b>VG</b></p>" });
    expect(normal).toContain("Media: VG+");
    expect(normal).toContain("Sleeve:");
    expect(normal).not.toContain("<p>");
  });

  it("excludes an eligible variant beyond the variant cap, and includes one inside it", () => {
    const product = (eligibleAt: number) => ({
      id: "gid://shop/Product/9",
      title: "Steely Dan - Aja",
      variants: Array.from({ length: CATALOG_LIMITS.variantsPerProduct + 1 }, (_, j) =>
        j === eligibleAt ? { id: `v${j}`, title: "Vinyl LP", price: { amount: 2000, currency: "USD" } } : { id: `v${j}`, title: "T-Shirt", price: { amount: 1000, currency: "USD" } },
      ),
    });
    expect(toListings({ products: [product(CATALOG_LIMITS.variantsPerProduct)] }, "s", "S", parseQuery("Aja"))).toEqual([]);
    const inside = toListings({ products: [product(CATALOG_LIMITS.variantsPerProduct - 1)] }, "s", "S", parseQuery("Aja"));
    expect(inside).toHaveLength(1);
    expect(inside[0]!.variantId).toBe(`v${CATALOG_LIMITS.variantsPerProduct - 1}`);
  });

  it("says when a store sent more than Relay processes", async () => {
    const big = { jsonrpc: "2.0", id: 1, result: { structuredContent: { products: Array.from({ length: CATALOG_LIMITS.products + 5 }, (_, i) => ({ id: `gid://shop/Product/${i}`, title: "Steely Dan - Aja", variants: [{ id: `v${i}`, title: "Vinyl LP" }] })) } } };
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(big) }), profileUrl: PROFILE });
    expect(r.stores[0]).toMatchObject({ status: "ok", capped: true });
    expect(r.stores[0]!.note).toMatch(/first 50 products/);
    const normal = await searchStores("Aja", [STORE], { fetcher: fakeNet(searchRoutes()), profileUrl: PROFILE });
    expect(normal.stores[0]!.capped).toBe(false);
  });
});

// ---------- public output and all three caches ----------

describe("what reaches public output and every cache", () => {
  // Short arbitrary values under sensitive keys, not only token-shaped ones.
  const MARKERS = ["q8zv", "w4kp", "h3jd", "m2rx", "p5tn", "MARKER_TXTMSG", "MARKER_BC", "MARKER_ID", "MARKER_SKU", "MARKER_KEY", "MARKER_SECRET", "MARKER_ERR500", "MARKER_HDR"];
  const absent = (text: string, where: string) => {
    for (const m of MARKERS) expect(text, `${m} in ${where}`).not.toContain(m);
  };
  const OTHER = "other.example";
  const OTHER_PLATFORM = "other-platform.example";
  const SAMPLE_HOST = SAMPLE_DOMAINS[0]!;

  /** Discovery documents with sensitive values nested inside the fields that diagnostics describe. */
  function markedDiscovery(host: string): Record<string, Route> {
    const routes = routesFor(host, "records.platform.example", PLATFORM_ROUTES);
    const poppy = JSON.parse(fixture("platform-0.4.poppy.json").replaceAll(STORE, host));
    poppy.extensions.ucp[0].config = { api_key: "m2rx" };
    routes[`https://${host}/.well-known/poppy.json`] = { body: json(poppy), headers: { "cache-control": "MARKER_HDR <x>" } };
    const prm = JSON.parse(fixture("platform.prm.json").replaceAll(STORE, host));
    prm.resource = { client_secret: "q8zv" };
    routes[`https://${host}/.well-known/oauth-protected-resource`] = json(prm);
    const as = JSON.parse(fixture("platform.as.json"));
    as.issuer = { password: "w4kp" };
    routes["https://accounts.platform.example/.well-known/oauth-authorization-server/authentication/1001"] = json(as);
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.version = { secret: "h3jd" };
    routes[`https://${host}/.well-known/ucp`] = json(ucp);
    return routes;
  }

  function markedCatalog(): string {
    const doc = JSON.parse(fixture("platform.search.json"));
    const products = doc.result.structuredContent.products;
    products[0].variants[0].barcodes.push({ value: "MARKER_BC" });
    products[2].id = "gid://shop/Product/3 MARKER_ID";
    products[2].variants[0].sku = "MARKER_SKU<b>";
    products[2].variants[0].id = { nested: "MARKER_ID" };
    return json(doc);
  }

  it("keeps markers out of every route's output and every cache key and payload, through the Worker", async () => {
    const cache = installCache();
    const textError = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: json({ ucp: { status: "error" }, messages: [{ code: "bad_request", content: "MARKER_TXTMSG" }], debug: { session: "p5tn" } }) }] } };
    const net = fakeNet({
      ...markedDiscovery(STORE),
      [MCP]: json(textError),
      ...routesFor(OTHER, OTHER_PLATFORM),
      [`https://${OTHER_PLATFORM}/api/ucp/mcp`]: markedCatalog(),
      ...markedDiscovery(SAMPLE_HOST),
      [BARCODE_LOOKUP]: json({ results: [{ id: 1234567, title: "Steely Dan - Aja" }] }),
      [TITLE_LOOKUP]: { status: 500, body: "MARKER_ERR500 stack trace" },
    });
    vi.stubGlobal("fetch", net);
    const w = worker();
    const env = { DISCOGS_CONSUMER_KEY: "MARKER_KEY", DISCOGS_CONSUMER_SECRET: "MARKER_SECRET" };

    const inspected = await get(w.h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const searched = await get(w.h, `/api/search?q=${encodeURIComponent("Aja under $40")}&stores=${STORE},${OTHER}`, env);
    const sampled = await get(w.h, "/api/sample");
    for (const [name, r] of [["inspect", inspected], ["search", searched], ["sample", sampled]] as const) {
      absent(r.text, name);
      expect(r.body.coverage.complete, name).toBe(true);
    }
    // The Discogs credentials went to Discogs, and nowhere else.
    expect(net.calls.filter((c) => new Headers(c.init.headers).has("authorization")).every((c) => c.url.startsWith("https://api.discogs.com/"))).toBe(true);

    // All three cache layers were written, so the absence checks below aren't vacuous.
    expect(cache.puts.some((p) => p.key.includes("response-cache.relay.internal/v4/") && p.key.includes("/inspect?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes("/sample?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes(encodeURIComponent("discovery:v4:")))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes(encodeURIComponent("discogs:answers:v3")))).toBe(true);
    for (const p of cache.puts) {
      absent(p.key, "cache key");
      absent(p.body, `cache payload ${p.key}`);
    }

    // Positive controls: typed summaries, safe context, valid identifiers, and Discogs results stay useful.
    expect(inspected.text).toContain("an object");
    expect(inspected.text).toContain('it must be exactly \\"https://www.records.example\\"');
    expect(inspected.text).toContain("records.platform.example");
    const store = searched.body.stores.find((s: { store: string }) => s.store === STORE);
    expect(store.note).toBe("UCP error: bad_request");
    // The message's own code is under a key the redaction policy treats as sensitive, so the trace redacts it there.
    const trace = JSON.parse(store.exchanges.find((e: { method: string }) => e.method === "POST").body);
    expect(trace.result.content[0].parsed.messages).toEqual([{ code: "[redacted]", content: "[omitted: text from the store]" }]);
    expect(json(store.exchanges)).not.toContain("bad_request");
    const listings = searched.body.listings as { productId: string; variantId: string | null; sku: string | null; barcodes: string[]; discogs: { releaseId: number | null; url: string } }[];
    const first = listings.find((l) => l.productId === "gid://shop/Product/1")!;
    expect(first.barcodes).toEqual(["076732100614"]);
    expect(first.discogs.releaseId).toBe(1234567);
    const third = listings.find((l) => l.productId === "")!;
    expect(third).toBeDefined();
    expect(third.variantId).toBeNull();
    expect(third.sku).toBeNull();
    expect(listings.some((l) => l.discogs.url.startsWith("https://www.discogs.com/search/?q="))).toBe(true);
    expect(sampled.body.findings.some((f: { id: string }) => f.id === "issuer.resource")).toBe(true);
  });

  it("uses a sensitive catalog endpoint for this request only: routed intact, never shown or cached", async () => {
    for (const endpoint of ["https://records.platform.example/api/ucp/mcp?key=MARKER_RQ", "https://records.platform.example/api/ucp/mcp/MARKERRQ0123456789abcdefghijklmnopqrstuv"]) {
      const cache = installCache();
      const ucp = JSON.parse(fixture("platform.ucp.json"));
      ucp.ucp.services["dev.ucp.shopping"][0].endpoint = endpoint;
      const net = fakeNet({ ...PLATFORM_ROUTES, [UCP_URL]: json(ucp), [endpoint]: fixture("platform.search.json") });
      vi.stubGlobal("fetch", net);
      const w = worker();
      const first = await get(w.h, `/api/search?q=Aja&stores=${STORE}`);
      expect(net.calls.filter((c) => c.init.method === "POST").map((c) => c.url), endpoint).toEqual([endpoint]);
      expect(first.body.stores[0].status, endpoint).toBe("ok");
      expect(first.body.stores[0].endpoint, endpoint).toBe("https://records.platform.example/[rest not shown]");
      expect(first.text, endpoint).not.toContain("MARKER");
      for (const p of cache.puts) expect(p.key + p.body, endpoint).not.toContain("MARKER");
      const discovery = cache.puts.filter((p) => p.key.includes("discovery"));
      for (const d of discovery) expect(Object.keys(JSON.parse(d.body)), endpoint).not.toContain(STORE);
      // A repeat search rediscovers the store and searches it again.
      const poppyBefore = net.calls.filter((c) => c.url === POPPY_URL).length;
      const again = await get(w.h, `/api/search?q=${encodeURIComponent("Aja LP")}&stores=${STORE}`);
      expect(net.calls.filter((c) => c.url === POPPY_URL).length, endpoint).toBe(poppyBefore + 1);
      expect(again.body.stores[0].status, endpoint).toBe("ok");
      vi.unstubAllGlobals();
    }
  });

  it("caches a shareable endpoint, revalidates it on reuse, and still searches on a hit", async () => {
    const cache = installCache();
    const net = fakeNet(searchRoutes());
    vi.stubGlobal("fetch", net);
    const w = worker();
    await get(w.h, `/api/search?q=Aja&stores=${STORE}`);
    const record = cache.puts.find((p) => p.key.includes(encodeURIComponent("discovery:v4:")))!;
    expect(JSON.parse(record.body)[STORE]).toMatchObject({ mcpEndpoint: MCP, catalogSearch: true });
    const poppyBefore = net.calls.filter((c) => c.url === POPPY_URL).length;
    const postsBefore = net.calls.filter((c) => c.url === MCP).length;
    const again = await get(w.h, `/api/search?q=${encodeURIComponent("Aja LP")}&stores=${STORE}`);
    expect(net.calls.filter((c) => c.url === POPPY_URL).length).toBe(poppyBefore);
    expect(net.calls.filter((c) => c.url === MCP).length).toBe(postsBefore + 1);
    expect(again.body.stores[0].note).toMatch(/discovery reused/);
  });

  it("never reads routing records from the previous namespace", async () => {
    const cache = installCache();
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent(`discovery:v3:${STORE}`)}`, {
      body: json({ [STORE]: { host: STORE, storeName: "LEGACY_MARKER", discovery: { verdict: "usable", headline: "x" }, mcpEndpoint: "https://evil.example/mcp", capabilities: [CATALOG_SEARCH] } }),
      headers: [],
    });
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:v3")))).toBe(false);
    expect(net.calls.some((c) => c.url.includes("evil.example"))).toBe(false);
    expect(json(r)).not.toContain("LEGACY_MARKER");
    expect(r.stores[0]!.status).toBe("ok");
  });
});

// ---------- catalog eligibility ----------

describe("catalog eligibility from the full capability list", () => {
  const withCapabilities = (names: string[]) => {
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.capabilities = Object.fromEntries(names.map((n) => [n, [{ version: "2026-08-25" }]]));
    return { ...searchRoutes(), [UCP_URL]: json(ucp) };
  };
  const filler = Array.from({ length: 120 }, (_, i) => `com.example.filler${i}`);

  it("searches a store whose catalog search capability is listed after the first 100, cold and warm", async () => {
    installCache();
    const net = fakeNet(withCapabilities([...filler, "dev.ucp.common.ask", CATALOG_SEARCH]));
    const cold = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(cold.stores[0]!.status).toBe("ok");
    expect(cold.listings.length).toBeGreaterThan(0);
    expect(net.calls.filter((c) => c.url === MCP)).toHaveLength(1);
    const warm = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(net.calls.filter((c) => c.url === POPPY_URL)).toHaveLength(1);
    expect(net.calls.filter((c) => c.url === MCP)).toHaveLength(2);
    expect(warm.stores[0]!.status).toBe("ok");
    // The public report still shows at most 100 capability names.
    const report = await inspect(STORE, net, new Date(), { fallback04: true });
    expect(report.ucp!.capabilities).toHaveLength(100);
    expect(report.ucp!.capabilities).not.toContain(CATALOG_SEARCH);
  });

  it("doesn't search a store without catalog search, cold or warm", async () => {
    installCache();
    const net = fakeNet(withCapabilities([...filler, "dev.ucp.common.ask"]));
    for (const run of ["cold", "warm"]) {
      const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
      expect(r.stores[0]!.status, run).toBe("no-ucp");
    }
    expect(net.calls.some((c) => c.url === MCP)).toBe(false);
  });

  it("searches a store with catalog search inside the first 100 too", async () => {
    const net = fakeNet(withCapabilities([CATALOG_SEARCH, "dev.ucp.common.ask", ...filler]));
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(r.stores[0]!.status).toBe("ok");
  });

  it("rejects a cached record of the old shape and rediscovers", async () => {
    const cache = installCache();
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent(`discovery:v4:${STORE}`)}`, {
      body: json({ [STORE]: { host: STORE, storeName: null, discovery: { verdict: "usable", headline: "x" }, mcpEndpoint: MCP, capabilities: [] } }),
      headers: [],
    });
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(net.calls.some((c) => c.url === POPPY_URL)).toBe(true);
    expect(r.stores[0]!.status).toBe("ok");
  });
});

// ---------- Unicode ----------

describe("Unicode-safe truncation and fallback links", () => {
  const EMOJI = "\uD83D\uDE00";
  const crossing = `Steely Dan - Aja ${"A".repeat(CATALOG_LIMITS.titleChars - 18)}${EMOJI}`;
  const unpaired = "Steely Dan - Aja \uD83D";

  it("never splits a surrogate pair when cutting, and repairs unpaired ones", () => {
    expect(crossing.length).toBe(CATALOG_LIMITS.titleChars + 1);
    expect(crossing.charCodeAt(CATALOG_LIMITS.titleChars - 1)).toBe(0xd83d);
    const cut = sanitizeText(crossing, CATALOG_LIMITS.titleChars);
    expect(LONE_SURROGATE.test(cut)).toBe(false);
    expect(cut.endsWith("…")).toBe(true);
    expect(sliceUnits(`ab${EMOJI}`, 3)).toBe("ab");
    expect(sliceUnits(`ab${EMOJI}`, 4)).toBe(`ab${EMOJI}`);
    expect(LONE_SURROGATE.test(sanitizeText(unpaired))).toBe(false);
    expect(sanitizeText("Björk - Homogenic 日本盤")).toBe("Björk - Homogenic 日本盤");
    expect(() => discogsSearchLink(unpaired)).not.toThrow();
    expect(discogsSearchLink("Steely Dan Aja")).toContain("q=Steely%20Dan%20Aja");
  });

  function unicodeCatalog(): string {
    const doc = JSON.parse(fixture("platform.search.json"));
    const products = doc.result.structuredContent.products;
    products[0].title = crossing;
    products[2].title = unpaired;
    return json(doc);
  }

  for (const discogs of [undefined, { key: "MARKER_KEY", secret: "MARKER_SECRET" }]) {
    it(`keeps every store's listings with titles that cross the cap or are malformed (Discogs ${discogs ? "on" : "off"})`, async () => {
      const OTHER = "other.example";
      const net = fakeNet({ ...PLATFORM_ROUTES, [MCP]: unicodeCatalog(), ...routesFor(OTHER, "other-platform.example") });
      const r = await searchStores("Aja under $40", [STORE, OTHER], { fetcher: net, profileUrl: PROFILE, discogs });
      expect(r.stores.map((s) => s.status)).toEqual(["ok", "ok"]);
      expect(r.listings.some((l) => l.store === STORE)).toBe(true);
      expect(r.listings.some((l) => l.store === OTHER)).toBe(true);
      for (const l of r.listings) {
        expect(LONE_SURROGATE.test(l.title), l.title).toBe(false);
        expect(l.title.length).toBeLessThanOrEqual(CATALOG_LIMITS.titleChars + 1);
        expect(() => decodeURIComponent(l.discogs!.url)).not.toThrow();
        expect(l.discogs!.url).toMatch(/^https:\/\/www\.discogs\.com\/(search\/\?q=|release\/)/);
      }
      const ordinary = r.listings.find((l) => l.store === OTHER && l.title === "Steely Dan - Aja")!;
      expect(decodeURIComponent(ordinary.discogs!.url)).toContain("q=Steely Dan Aja");
    });
  }

  it("answers through the Worker for the same stores", async () => {
    const OTHER = "other.example";
    vi.stubGlobal("fetch", fakeNet({ ...PLATFORM_ROUTES, [MCP]: unicodeCatalog(), ...routesFor(OTHER, "other-platform.example") }));
    const { res, body } = await get(worker().h, `/api/search?q=Aja&stores=${STORE},${OTHER}`, { DISCOGS_CONSUMER_KEY: "k", DISCOGS_CONSUMER_SECRET: "s" });
    expect(res.status).toBe(200);
    expect(body.stores.map((s: { status: string }) => s.status)).toEqual(["ok", "ok"]);
  });
});
