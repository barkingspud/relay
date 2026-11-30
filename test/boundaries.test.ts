// Boundary tests through the Worker handler and the search pipeline: one completion result for the
// response, the page, and the caches; waits bounded by the request deadline; typed upstream
// timeouts; processing bounded after streaming; what reaches public output and all three caches;
// catalog eligibility from the full capability list; and Unicode-safe truncation.
// Everything here uses synthetic hosts, fake credentials, and in-memory fetch and cache doubles.

import { afterEach, describe, expect, it, vi } from "vitest";
import { getJson, putJson } from "../src/cache";
import { cacheKey, createHandler } from "../src/index";
import { PAGE_HTML } from "../src/page";
import { inspect } from "../src/inspect";
import { Invocation, readBounded, REQUEST_LIMIT } from "../src/limits";
import { displayUrl, EMBEDDED_INVALID, EMBEDDED_TOO_DEEP, EMBEDDED_TOO_LONG, isShareableUrl, MAX_EMBEDDED_CHARS, MAX_EMBEDDED_SHOWN, nameOf, publicUrl, redactValue, sanitizeText, sliceUnits, URL_NOT_CHECKED } from "../src/redact";
import { runSample, SAMPLE_DOMAINS } from "../src/sample";
import { CATALOG_LIMITS, descText, discogsSearchLink, parseQuery, searchStores, toListings } from "../src/search";
import type { Fetcher } from "../src/types";
import { fakeNet, fixture, PLATFORM_ROUTES, type Route, SPEC_EXAMPLE_ROUTES } from "./helpers";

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
    // The pending write is optional work: the planned work finished, so the response is complete.
    // The deadline passed while the write was pending, so the outer write is skipped, not made.
    expect(body.coverage).toMatchObject({ complete: true, stoppedBy: null });
    expect(body.coverage.cacheOpsSkipped).toBeGreaterThanOrEqual(1);
    expect(cache.puts.some((p) => p.key.includes("response-cache"))).toBe(false);
    expect(res.headers.get("cache-control")).toMatch(/^public/);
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
    const big = { jsonrpc: "2.0", id: 1, result: { structuredContent: { ucp: { version: "2026-08-25" }, products: Array.from({ length: CATALOG_LIMITS.products + 5 }, (_, i) => ({ id: `gid://shop/Product/${i}`, title: "Steely Dan - Aja", variants: [{ id: `v${i}`, title: "Vinyl LP" }] })) } } };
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

  /**
   * Discovery documents with sensitive values nested inside the fields that diagnostics describe.
   * With `malformedVersion`, the UCP marker sits in a malformed profile version (the store can then
   * be diagnosed but not searched, RELAY-007); otherwise it sits in a capability's config, and the
   * profile stays compatible so the catalog path is exercised too.
   */
  function markedDiscovery(host: string, malformedVersion = true): Record<string, Route> {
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
    if (malformedVersion) ucp.ucp.version = { secret: "h3jd" };
    else ucp.ucp.capabilities["dev.ucp.common.identity_linking"][0].config = { secret: "h3jd" };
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
      ...markedDiscovery(STORE, false),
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
    expect(cache.puts.some((p) => p.key.includes("response-cache.relay.internal/v7/") && p.key.includes("/inspect?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes("/sample?"))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes(encodeURIComponent("discovery:v6:")))).toBe(true);
    expect(cache.puts.some((p) => p.key.includes(encodeURIComponent("discogs:answers:v4")))).toBe(true);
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
    // A UCP message code is public protocol information in its message context, so the trace shows it;
    // the message text and the unknown debug object are omitted and named.
    const trace = JSON.parse(store.exchanges.find((e: { method: string }) => e.method === "POST").body);
    expect(trace.result.content[0].parsed.messages).toEqual([{ code: "bad_request", content: "[omitted: text from the store]" }]);
    expect(trace.result.content[0].parsed.omitted).toContain("debug");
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
    const record = cache.puts.find((p) => p.key.includes(encodeURIComponent("discovery:v6:")))!;
    expect(JSON.parse(record.body)[STORE]).toMatchObject({ mcpEndpoint: MCP, catalogSearch: true, ucpVersion: "2026-08-25" });
    const poppyBefore = net.calls.filter((c) => c.url === POPPY_URL).length;
    const postsBefore = net.calls.filter((c) => c.url === MCP).length;
    const again = await get(w.h, `/api/search?q=${encodeURIComponent("Aja LP")}&stores=${STORE}`);
    expect(net.calls.filter((c) => c.url === POPPY_URL).length).toBe(poppyBefore);
    expect(net.calls.filter((c) => c.url === MCP).length).toBe(postsBefore + 1);
    expect(again.body.stores[0].note).toMatch(/discovery reused/);
  });

  it("never reads routing records from the previous namespace", async () => {
    const cache = installCache();
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent(`discovery:v4:${STORE}`)}`, {
      body: json({ [STORE]: { host: STORE, storeName: "LEGACY_MARKER", discovery: { verdict: "usable", headline: "x" }, mcpEndpoint: "https://evil.example/mcp", capabilities: [CATALOG_SEARCH] } }),
      headers: [],
    });
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:v4")))).toBe(false);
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
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent(`discovery:v5:${STORE}`)}`, {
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

// ---------- contextual public projection: confidentiality and fidelity ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SAMPLE_JWT = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJNQVJLRVJKV1QifQ.c2lnbmF0dXJlTUFSS0VSSldU";

describe("contextual redaction keeps public protocol metadata and hides secrets", () => {
  it("keeps public OAuth, UCP, and key metadata exactly as published", () => {
    const doc = {
      issuer: "https://auth.example.com",
      token_endpoint: "https://auth.example.com/oauth/token",
      device_authorization_endpoint: "https://auth.example.com/oauth/device",
      jwks_uri: "https://auth.example.com/.well-known/jwks.json",
      scopes_supported: ["orders:read", "poppy:browser-sign-in"],
      code_challenge_methods_supported: ["S256"],
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["private_key_jwt"],
      grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code"],
      jwks: { keys: [{ kty: "EC", crv: "P-256", kid: "relay-test-1", alg: "ES256", use: "sig", x: "PUBLICX0123456789", y: "PUBLICY0123456789" }] },
      rsa: { kty: "RSA", kid: "relay-test-2", n: "PUBLICN0123456789", e: "AQAB" },
      ucp: { payment_handlers: { "com.example.pay": [{ id: "pay", config: { merchant_info: { merchant_id: "10000000000000000001" } } }] } },
      messages: [{ type: "error", code: "out_of_stock" }],
      error: { code: -32602 },
      errors: [{ code: "invalid_request" }],
      search: { q: "Aja", page: 2 },
      detached: { protected: "eyJhbGciOiJFUzI1NiJ9", signature: "c2lnbmF0dXJlMDEyMzQ1Njc4OQ" },
    };
    expect(redactValue(doc)).toEqual(doc);
  });

  it("hides every value type under a sensitive name, and private or symmetric key material in key-shaped objects", () => {
    const out = redactValue({
      api_key: 12345,
      client_secret: true,
      password: { nested: "MARKER_PW" },
      session: ["MARKER_S1", "MARKER_S2"],
      access_token: "MARKER_AT",
      keys: [
        { kty: "EC", crv: "P-256", x: "PUBLICX", y: "PUBLICY", d: "MARKER_ECD" },
        { kty: "oct", k: "MARKER_OCT" },
        { kty: "RSA", n: "PUBLICN", e: "AQAB", d: 1234567, p: { v: "MARKER_P" }, q: ["MARKER_Q"], dp: "MARKER_DP", dq: "MARKER_DQ", qi: "MARKER_QI", oth: [{ r: "MARKER_OTH" }] },
      ],
      // Malformed keys: no `kty`, but key-shaped by their members or by where they sit.
      loose: { d: "MARKER_LOOSE", x: "PUBLICX2" },
      signing_key: { d: "MARKER_SIGNING" },
    }) as Record<string, any>;
    const text = JSON.stringify(out);
    expect(text).not.toContain("MARKER");
    expect(text).not.toContain("1234567");
    expect(out.api_key).toBe("[redacted]");
    expect(out.client_secret).toBe("[redacted]");
    expect(out.password).toBe("[redacted]");
    expect(out.session).toBe("[redacted]");
    expect(out.keys[0]).toEqual({ kty: "EC", crv: "P-256", x: "PUBLICX", y: "PUBLICY", d: "[redacted]" });
    expect(out.keys[2].n).toBe("PUBLICN");
    expect(out.loose.x).toBe("PUBLICX2");
  });

  it("keeps generic names hidden outside their public contexts, and secret-shaped values hidden inside them", () => {
    const out = redactValue({
      code: "MARKER_TOPCODE",
      oauth: { code: "MARKER_AUTHCODE" },
      merchant: { merchant_id: "MARKER_MERCHANT" },
      ucp: { payment_handlers: { pay: [{ merchant_id: "sk_live_MARKERmerchant0123" }] } },
      messages: [{ code: "sk_live_MARKERcode01234567" }],
      lone: { signature: "c2lnbmF0dXJlTUFSS0VSU0lH" },
      signed: { protected: "eyJhbGciOiJFUzI1NiJ9", payload: "eyJzdWIiOiJ4In0", signature: "MARKERSIGNATUREwithpayload" },
      description: `Use ${SAMPLE_JWT} at checkout`,
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain("MARKER");
    expect(text).not.toContain("c2lnbmF0dXJlTUFSS0VSU0lH");
    expect(text).toContain("Use [redacted] at checkout");
  });

  it("shows public key, merchant, and extension metadata through the Worker, and hides the secrets beside them", async () => {
    const cache = installCache();
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.signing_keys = [{ kty: "EC", crv: "P-256", kid: "relay-test-key", alg: "ES256", x: "PUBLICXCOORD0123", y: "PUBLICYCOORD0123", d: "MARKER_JWKD" }];
    const poppy = JSON.parse(fixture("platform-0.4.poppy.json"));
    poppy.extensions["com.example.loyalty"] = [{ version: "1", label: "Loyalty points", config: { api_key: "MARKER_EXTKEY", session: 98765432109876 } }];
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp), [POPPY_URL]: json(poppy) }));
    const w = worker();
    const r = await get(w.h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    for (const text of [r.text, ...cache.puts.map((p) => p.body)]) {
      expect(text).not.toContain("MARKER");
      expect(text).not.toContain("98765432109876");
      expect(text).toContain("relay-test-key");
      expect(text).toContain("PUBLICXCOORD0123");
      expect(text).toContain("10000000000000000001");
      expect(text).toContain("Loyalty points");
    }
    expect(cache.puts.some((p) => p.key.includes("/inspect?"))).toBe(true);
  });

  it("keeps the spec example's public metadata visible through the Worker", async () => {
    vi.stubGlobal("fetch", fakeNet(SPEC_EXAMPLE_ROUTES));
    const r = await get(worker().h, "/api/inspect?domain=example.com");
    expect(r.body.verdict).toBe("usable");
    expect(r.text).toContain("https://auth.example.com/oauth/token");
    expect(r.text).toContain("urn:ietf:params:oauth:grant-type:device_code");
    expect(r.text).toContain("orders:read");
    expect(r.text).not.toContain("[redacted]");
  });
});

// ---------- canonical routing URLs ----------

describe("routing URLs are shared only in canonical form", () => {
  it("treats a URL the parser would rewrite as unshareable, and ordinary URLs as shareable", () => {
    for (const ok of [MCP, `${MCP}/`, "https://records.platform.example", "https://records.platform.example/"]) expect(isShareableUrl(ok), ok).toBe(true);
    for (const bad of [
      "https://records.platform.example/x/../api/ucp/mcp",
      "https://records.platform.example/./api/ucp/mcp",
      "https://Records.Platform.Example/api/ucp/mcp",
      "https://records.platform.example/api/ucp/mcp?x=1",
      "https://user:pw@records.platform.example/api/ucp/mcp",
      "https://records.platform.example/api/ucp/mcp#f",
      "https://records.platform.example/api/\tucp/mcp",
    ])
      expect(isShareableUrl(bad), bad).toBe(false);
    expect(publicUrl("https://records.platform.example/MARKERNORM/../api/ucp/mcp")).toBe("https://records.platform.example/[rest not shown]");
    expect(publicUrl(MCP)).toBe(MCP);
  });

  it("routes a non-canonical endpoint to its canonical form for this request only, never shown or cached", async () => {
    const endpoint = "https://records.platform.example/MARKERNORM/../api/ucp/mcp";
    const cache = installCache();
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.services["dev.ucp.shopping"][0].endpoint = endpoint;
    const net = fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp) });
    vi.stubGlobal("fetch", net);
    const w = worker();
    const first = await get(w.h, `/api/search?q=Aja&stores=${STORE}`);
    expect(net.calls.filter((c) => c.init.method === "POST").map((c) => c.url)).toEqual([MCP]);
    expect(first.body.stores[0].status).toBe("ok");
    expect(first.body.stores[0].endpoint).toBe("https://records.platform.example/[rest not shown]");
    expect(first.text).not.toContain("MARKERNORM");
    for (const p of cache.puts) expect(p.key + p.body).not.toContain("MARKERNORM");
    for (const d of cache.puts.filter((p) => p.key.includes("discovery"))) expect(Object.keys(JSON.parse(d.body))).not.toContain(STORE);
    const poppyBefore = net.calls.filter((c) => c.url === POPPY_URL).length;
    const again = await get(w.h, `/api/search?q=${encodeURIComponent("Aja LP")}&stores=${STORE}`);
    expect(net.calls.filter((c) => c.url === POPPY_URL).length).toBe(poppyBefore + 1);
    expect(again.body.stores[0].status).toBe("ok");
  });

  it("shows a service endpoint in the inspect trace the same way as the structured endpoint field", async () => {
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.services["dev.ucp.shopping"][0].endpoint = "https://records.platform.example/MARKERNORM/../api/ucp/mcp";
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(r.text).not.toContain("MARKERNORM");
    expect(r.body.ucp.mcpEndpoint).toBe("https://records.platform.example/[rest not shown]");
    const shown = (r.body.steps as { exchanges: { url: string; body?: string }[] }[]).flatMap((s) => s.exchanges).find((e) => e.url === UCP_URL)!;
    const trace = JSON.parse(shown.body!);
    expect(trace.ucp.services["dev.ucp.shopping"][0].endpoint).toBe(r.body.ucp.mcpEndpoint);
    // An ordinary endpoint in the same profile is shown in full.
    expect(trace.ucp.services["dev.ucp.common"][0].endpoint).toBe(MCP);
  });
});

// ---------- catalog identifiers ----------

describe("catalog identifiers with a recognizable credential are left out", () => {
  it("omits credential-shaped product ids, variant ids, SKUs, and links through the Worker, and keeps ordinary ones", async () => {
    const cache = installCache();
    const doc = JSON.parse(fixture("platform.search.json"));
    const products = doc.result.structuredContent.products;
    products[2].id = "gid://shop/Product/AKIAMARKERA3XXXXXXXX";
    products[2].variants[0].id = "gid://shop/ProductVariant/xoxb-MARKERvariant123";
    products[2].variants[0].sku = "xoxp-MARKERsku012345";
    products[2].variants[0].url = "https://www.records.example/products/aja?token=sk_live_MARKERurl012345";
    vi.stubGlobal("fetch", fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(doc) }));
    const r = await get(worker().h, `/api/search?q=Aja&stores=${STORE}`);
    expect(r.text).not.toContain("MARKER");
    for (const p of cache.puts) expect(p.key + p.body).not.toContain("MARKER");
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(true);
    const listings = r.body.listings as { productId: string; variantId: string | null; sku: string | null; url: string | null; barcodes: string[] }[];
    const ordinary = listings.find((l) => l.productId === "gid://shop/Product/1")!;
    expect(ordinary).toMatchObject({ variantId: "gid://shop/ProductVariant/11", sku: "ABC-1006", barcodes: ["076732100614"] });
    expect(ordinary.url).toBe("https://www.records.example/products/steely-dan-aja-1977");
    const omitted = listings.find((l) => l.productId === "")!;
    expect(omitted).toMatchObject({ variantId: null, sku: null, url: null });
  });
});

// ---------- MCP error and extra-field projection ----------

describe("MCP responses in the trace keep codes and drop store-written text", () => {
  const traceOf = async (response: unknown) => {
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(response) }), profileUrl: PROFILE });
    const store = r.stores[0]!;
    const post = store.exchanges.find((e) => e.method === "POST")!;
    return { r, store, text: json(r), trace: JSON.parse(post.body!) };
  };

  it("summarizes a tool error's JSON content without showing it, and keeps the code in the note", async () => {
    const { store, text, trace } = await traceOf({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: json({ ucp: { status: "error" }, messages: [{ code: "bad_request", content: "MARKER_A4JSON" }] }) }] } });
    expect(text).not.toContain("MARKER");
    expect(store.note).toBe("UCP error: bad_request");
    expect(trace.result).toEqual({ isError: true, content: "[1 content item from a tool error, not shown]" });
  });

  it("summarizes a tool error's plain text", async () => {
    const { store, text, trace } = await traceOf({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "MARKER_A4TEXT at db.internal:5432" }] } });
    expect(text).not.toContain("MARKER");
    expect(text).not.toContain("db.internal");
    expect(store.status).toBe("error");
    expect(trace.result.isError).toBe(true);
  });

  it("names unknown fields beside a valid catalog without showing them, and keeps the listings", async () => {
    const doc = JSON.parse(fixture("platform.search.json"));
    doc.meta = { note: "MARKER_A4TOP" };
    doc.result.debug = { trace: "MARKER_A4RESULT" };
    doc.result.structuredContent.extra = "MARKER_A4SC";
    const { r, store, text, trace } = await traceOf(doc);
    expect(text).not.toContain("MARKER");
    expect(store.status).toBe("ok");
    expect(r.listings.length).toBeGreaterThan(0);
    expect(trace.omitted).toContain("meta");
    expect(trace.result.omitted).toContain("debug");
    expect(trace.result.structuredContent.omitted).toContain("extra");
    expect(trace.result.structuredContent.ucp.version).toBe("2026-08-25");
  });

  it("keeps a structured UCP error's code and drops its content and extra fields", async () => {
    const { store, text, trace } = await traceOf({
      jsonrpc: "2.0",
      id: 1,
      result: { structuredContent: { ucp: { version: "2026-08-25", status: "error" }, messages: [{ type: "error", code: "out_of_stock", content: "MARKER_A4MSG" }], hint: "MARKER_A4HINT" } },
    });
    expect(text).not.toContain("MARKER");
    expect(store.note).toBe("UCP error: out_of_stock");
    expect(trace.result.structuredContent.messages).toEqual([{ code: "out_of_stock", type: "error", content: "[omitted: text from the store]" }]);
    expect(trace.result.structuredContent.ucp.status).toBe("error");
    expect(trace.result.structuredContent.omitted).toContain("hint");
  });

  it("keeps a JSON-RPC error's code and drops its message, data, and extra fields", async () => {
    const { store, text, trace } = await traceOf({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "MARKER_A4ERRMSG", data: { stack: "MARKER_A4DATA" } }, extra: "MARKER_A4X" });
    expect(text).not.toContain("MARKER");
    expect(store.note).toBe("The store answered with JSON-RPC error -32000.");
    expect(trace.error).toEqual({ code: -32000, message: "[omitted: text from the store]" });
    expect(trace.omitted).toContain("extra");
  });
});

// ---------- every cache layer is rebuilt on read ----------

describe("cached entries are rebuilt and validated on read", () => {
  const DISCOVERY_KEY = `https://cache.relay.internal/${encodeURIComponent(`discovery:v6:${STORE}`)}`;
  const DISCOGS_KEY = `https://cache.relay.internal/${encodeURIComponent("discogs:answers:v4")}`;
  const record = (over: Record<string, unknown> = {}, discovery: Record<string, unknown> = {}) => ({
    [STORE]: {
      host: STORE,
      storeName: "Example Records",
      discovery: { verdict: "usable", headline: "Usable through the 0.4 fallback.", declaredVersion: "0.4", chosenVersion: "0.4", fallback: true, signedOutOnly: true, ...discovery },
      mcpEndpoint: MCP,
      catalogSearch: true,
      ucpVersion: "2026-08-25",
      ...over,
    },
  });

  it("uses a current discovery record with extra fields, rebuilt without them", async () => {
    const cache = installCache();
    cache.store.set(DISCOVERY_KEY, { body: json(record({ trace: "MARKER_A5R" }, { extra: "MARKER_A5D" })), headers: [] });
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
    expect(net.calls.some((c) => c.url === POPPY_URL)).toBe(false);
    expect(r.stores[0]!.status).toBe("ok");
    expect(r.stores[0]!.note).toMatch(/discovery reused/);
    expect(json(r)).not.toContain("MARKER");
  });

  it("rejects a current discovery record with a malformed field or a non-canonical endpoint, and rediscovers", async () => {
    for (const bad of [record({}, { fallback: "yes" }), record({ catalogSearch: 1 }), record({ mcpEndpoint: "https://records.platform.example/x/../api/ucp/mcp" }), record({ storeName: { name: "MARKER_A5N" } })]) {
      const cache = installCache();
      cache.store.set(DISCOVERY_KEY, { body: json(bad), headers: [] });
      const net = fakeNet(searchRoutes());
      const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE });
      expect(net.calls.some((c) => c.url === POPPY_URL)).toBe(true);
      expect(r.stores[0]!.status).toBe("ok");
      expect(json(r)).not.toContain("MARKER");
      vi.unstubAllGlobals();
    }
  });

  it("uses a cached Discogs answer rebuilt without extra fields", async () => {
    const cache = installCache();
    cache.store.set(DISCOGS_KEY, { body: json({ [BARCODE_LOOKUP]: { releaseId: 1234567, url: "https://www.discogs.com/release/1234567", title: "Steely Dan - Aja", how: "barcode", extra: "MARKER_A5DG" } }), headers: [] });
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "k", secret: "s" } });
    expect(net.calls.some((c) => c.url === BARCODE_LOOKUP)).toBe(false);
    expect(r.listings.find((l) => l.productId === "gid://shop/Product/1")!.discogs!.releaseId).toBe(1234567);
    expect(json(r)).not.toContain("MARKER");
  });

  it("skips Discogs entries with a bad key or a credential-shaped title, and never writes them back", async () => {
    const cache = installCache();
    const badKey = "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3&token=MARKER_A5KEY";
    cache.store.set(DISCOGS_KEY, {
      body: json({
        [badKey]: { releaseId: 7, url: "https://www.discogs.com/release/7", title: "x", how: "barcode" },
        [BARCODE_LOOKUP]: { releaseId: 7, url: "https://www.discogs.com/release/7", title: SAMPLE_JWT, how: "barcode" },
      }),
      headers: [],
    });
    const net = fakeNet({ ...searchRoutes(), [BARCODE_LOOKUP]: json({ results: [{ id: 1234567, title: "Steely Dan - Aja" }] }) });
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "k", secret: "s" } });
    expect(net.calls.some((c) => c.url === BARCODE_LOOKUP)).toBe(true);
    expect(r.listings.find((l) => l.productId === "gid://shop/Product/1")!.discogs!.releaseId).toBe(1234567);
    const written = cache.puts.filter((p) => p.key === DISCOGS_KEY);
    expect(written.length).toBeGreaterThan(0);
    for (const t of [json(r), ...written.map((p) => p.body)]) {
      expect(t).not.toContain("MARKER");
      expect(t).not.toContain("eyJzdWIiOiJNQVJLRVJKV1QifQ");
    }
  });

  it("never looks up entries under the previous namespaces", async () => {
    const cache = installCache();
    const old = (k: string) => `https://cache.relay.internal/${encodeURIComponent(k)}`;
    cache.store.set(old(`discovery:v4:${STORE}`), { body: json(record({ storeName: "LEGACY_MARKER" })), headers: [] });
    cache.store.set(old("discogs:answers:v3"), { body: json({ [BARCODE_LOOKUP]: { releaseId: 1, url: "https://www.discogs.com/release/1", title: "LEGACY_MARKER", how: "barcode" } }), headers: [] });
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker();
    const r = await get(w.h, `/api/search?q=Aja&stores=${STORE}`, { DISCOGS_CONSUMER_KEY: "k", DISCOGS_CONSUMER_SECRET: "s" });
    await get(w.h, `/api/inspect?domain=${STORE}`);
    expect(r.text).not.toContain("LEGACY_MARKER");
    expect(cache.matched.some((k) => k.includes("response-cache.relay.internal/v4/"))).toBe(false);
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:v4:")))).toBe(false);
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discogs:answers:v3")))).toBe(false);
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:v5:")))).toBe(false);
    expect(cache.matched.some((k) => k.includes("response-cache.relay.internal/v6/"))).toBe(false);
    expect(cache.matched.some((k) => k.includes("response-cache.relay.internal/v7/"))).toBe(true);
  });

  it("treats a marked outer entry that is malformed, incomplete, oversized, or has unexpected headers as a miss, and serves a valid one", async () => {
    const cache = installCache();
    const net = fakeNet(searchRoutes());
    vi.stubGlobal("fetch", net);
    const w = worker();
    const path = `/api/search?q=Aja&stores=${STORE}`;
    const key = cacheKey(new URL(`https://relay.test${path}`), "search", { q: "Aja", stores: STORE, invalid: "0" }).url;
    const cold = await get(w.h, path);
    expect(cold.res.headers.get("x-relay-cache")).toBe("miss");
    const valid = cache.store.get(key)!;
    expect(valid).toBeDefined();
    const warm = await get(w.h, path);
    expect(warm.res.headers.get("x-relay-cache")).toBe("hit");
    expect(warm.body.listings).toEqual(cold.body.listings);

    const leaky = JSON.parse(valid.body);
    leaky.leak = "MARKER_OUTER";
    const incomplete = { ...leaky, coverage: { ...leaky.coverage, complete: false } };
    const withHeader = (name: string, value: string): [string, string][] => [...valid.headers.filter(([n]) => n !== name), [name, value]];
    const variants: [string, { body: string; headers: [string, string][] }][] = [
      ["malformed", { body: '{"leak":"MARKER_OUTER"', headers: valid.headers }],
      ["incomplete", { body: json(incomplete), headers: valid.headers }],
      ["oversized", { body: json({ ...leaky, pad: "x".repeat(4 * 1024 * 1024) }), headers: valid.headers }],
      ["replayed hit header", { body: json(leaky), headers: withHeader("x-relay-cache", "hit") }],
      ["set-cookie", { body: json(leaky), headers: withHeader("set-cookie", "sid=MARKER_COOKIE") }],
      ["html", { body: json(leaky), headers: withHeader("content-type", "text/html") }],
      ["no marker", { body: json(leaky), headers: valid.headers.filter(([n]) => n !== "x-relay-complete") }],
    ];
    for (const [name, entry] of variants) {
      cache.store.set(key, entry);
      const posts = net.calls.filter((c) => c.url === MCP).length;
      const r = await get(w.h, path);
      expect(r.res.headers.get("x-relay-cache"), name).toBe("miss");
      expect(r.text, name).not.toContain("MARKER");
      expect(r.res.headers.get("set-cookie"), name).toBeNull();
      expect(net.calls.filter((c) => c.url === MCP).length, name).toBe(posts + 1);
      expect(r.body.coverage.complete, name).toBe(true);
    }
  });

  it("treats an outer entry whose body stalls as a miss within the deadline", async () => {
    const real = new FakeCache();
    const stalling = {
      match: async (req: Request) => (req.url.includes("response-cache") ? new Response(stalled().body, { headers: { "content-type": "application/json", "x-relay-complete": "1" } }) : real.match(req)),
      put: (req: Request, res: Response) => real.put(req, res),
    };
    vi.stubGlobal("caches", { default: stalling });
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const started = Date.now();
    const r = await get(worker(() => new Invocation({ deadlineMs: 120 })).h, `/api/search?q=Aja&stores=${STORE}`);
    expect(Date.now() - started).toBeLessThan(120 + 400);
    expect(r.res.headers.get("x-relay-cache")).toBe("miss");
    expect(r.res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers a query with a recognizable credential without caching it, and redacts it in the response", async () => {
    const cache = installCache();
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const secret = "sk_live_MARKERquery0123456789";
    const r = await get(worker().h, `/api/search?q=${encodeURIComponent(`Aja ${secret}`)}&stores=${STORE}`);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect(r.text).not.toContain(secret);
    expect(r.body.query.raw).toContain("[redacted]");
    expect(cache.matched.some((k) => k.includes("/search?"))).toBe(false);
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(false);
    for (const p of cache.puts) expect(p.key + p.body).not.toContain(secret);
  });
});

// ---------- embedded diagnostics ----------

describe("embedded JSON is bounded before it is parsed", () => {
  it("checks size and nesting before parsing, and never shows rejected text raw", () => {
    const deep = `${'{"a":'.repeat(100)}"MARKER_DEEP"${"}".repeat(100)}`;
    const long = `[${'"MARKER_LONG",'.repeat(Math.ceil(MAX_EMBEDDED_CHARS / 14))}1]`;
    const parse = vi.spyOn(JSON, "parse");
    const out = redactValue({ deep, long, broken: '{"secret": "MARKER_BROKEN"' }) as Record<string, string>;
    expect(parse.mock.calls.some(([t]) => t === deep || t === long)).toBe(false);
    expect(out).toEqual({ deep: EMBEDDED_TOO_DEEP, long: EMBEDDED_TOO_LONG, broken: EMBEDDED_INVALID });
  });

  it("redacts nested embedded JSON at every level", () => {
    const out = JSON.stringify(redactValue({ text: json({ label: "kept-outer", inner: json({ api_key: "MARKER_NESTED", label: "kept-inner" }) }) }));
    expect(out).not.toContain("MARKER");
    expect(out).toContain("kept-outer");
    expect(out).toContain("kept-inner");
    expect(out).toContain("[redacted]");
  });

  it("counts nesting across embedded levels", () => {
    const nest = (outer: number, inner: number, leaf: string) => {
      let v: unknown = { s: `${"[".repeat(inner)}${JSON.stringify(leaf)}${"]".repeat(inner)}` };
      for (let i = 1; i < outer; i++) v = { a: v };
      return v;
    };
    const tooDeep = JSON.stringify(redactValue(nest(40, 30, "MARKER_ACROSS")));
    expect(tooDeep).not.toContain("MARKER");
    expect(tooDeep).toContain(EMBEDDED_TOO_DEEP);
    expect(JSON.stringify(redactValue(nest(10, 10, "VISIBLE_ACROSS")))).toContain("VISIBLE_ACROSS");
  });

  it("shows accepted embedded JSON compact and capped, with the size limit exact", () => {
    const items = json({ items: Array.from({ length: 400 }, (_, i) => ({ n: i, label: "public label" })) });
    expect(items.length).toBeGreaterThan(MAX_EMBEDDED_SHOWN);
    expect(items.length).toBeLessThanOrEqual(MAX_EMBEDDED_CHARS);
    const shown = redactValue({ text: items }) as { text: string };
    expect(shown.text).not.toContain("\n");
    expect(shown.text.endsWith(" … (the rest is not shown)")).toBe(true);
    expect(shown.text.length).toBeLessThanOrEqual(MAX_EMBEDDED_SHOWN + " … (the rest is not shown)".length);
    const at = `["${"a".repeat(MAX_EMBEDDED_CHARS - 4)}"]`;
    expect(at.length).toBe(MAX_EMBEDDED_CHARS);
    expect((redactValue({ text: at }) as { text: string }).text).not.toBe(EMBEDDED_TOO_LONG);
    expect((redactValue({ text: `${at} ` }) as { text: string }).text).toBe(EMBEDDED_TOO_LONG);
  });

  it("applies the same bounds to embedded JSON in an inspect trace", async () => {
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.notes = json({ api_key: "MARKER_B4", label: "embedded-public" });
    ucp.ucp.deep_notes = `${'{"a":'.repeat(70)}"MARKER_B4DEEP"${"}".repeat(70)}`;
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(r.text).not.toContain("MARKER");
    expect(r.text).toContain("embedded-public");
    expect(r.text).toContain(EMBEDDED_TOO_DEEP);
  });
});

// ---------- completion consistency ----------

describe("completion means the planned work was done", () => {
  it("treats a value that arrives after the deadline as late, even when the timer fires late", async () => {
    const inv = new Invocation({ deadlineMs: 20 });
    vi.spyOn(inv, "remainingMs").mockReturnValue(60_000);
    const r = await inv.within(new Promise((res) => setTimeout(() => res("late"), 40)));
    expect(r).toEqual({ ok: false, timedOut: true });
  });

  it("doesn't decode an inner cache match that settles after the deadline", async () => {
    let pulled = false;
    const late = () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(c) {
              pulled = true;
              c.enqueue(new TextEncoder().encode("{}"));
              c.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "application/json" } },
      );
    vi.stubGlobal("caches", { default: { match: async () => (await sleep(120), late()), put: async () => {} } });
    const inv = new Invocation({ deadlineMs: 60 });
    expect(await getJson("discovery:v5:x", { live: () => !inv.expired(), deadline: inv.signal })).toBeNull();
    const net = fakeNet(searchRoutes());
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, invocation: new Invocation({ deadlineMs: 60 }) });
    await sleep(200);
    expect(pulled).toBe(false);
    expect(r.coverage.complete).toBe(false);
  });

  it("keeps a response whose outer cache write fails late complete and unaffected", async () => {
    const cache = installCache(new FakeCache((op, url) => (op === "put" && url.includes("response-cache") ? 500 : undefined), true));
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker(() => new Invocation({ deadlineMs: 300 }));
    const r = await get(w.h, `/api/search?q=Aja&stores=${STORE}`);
    expect(r.body.coverage.complete).toBe(true);
    expect(r.res.headers.get("x-relay-cache")).toBe("miss");
    await sleep(600);
    expect([...cache.store.keys()].some((k) => k.includes("response-cache"))).toBe(false);
  });

  // The cheapest exact-title listing has no barcode, so the first lookup is the title lookup and
  // every later one waits for the pause between lookups.
  it("marks Discogs enrichment incomplete when the deadline passes during the pause between lookups", async () => {
    const net = fakeNet({ ...searchRoutes(), [TITLE_LOOKUP]: json({ results: [] }) });
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "k", secret: "s" }, invocation: new Invocation({ deadlineMs: 250 }) });
    expect(net.calls.filter((c) => c.url.startsWith("https://api.discogs.com/"))).toHaveLength(1);
    expect(r.discogs.complete).toBe(false);
    expect(r.coverage).toMatchObject({ complete: false, stoppedBy: "deadline", enrichmentIncomplete: true });
    expect(r.stores[0]!.status).toBe("ok");
  });

  it("marks Discogs enrichment incomplete when the deadline passes while a lookup's body is read", async () => {
    const healthy = fakeNet(searchRoutes());
    const net: Fetcher = async (url, init) => (url === TITLE_LOOKUP ? (healthy.calls.push({ url, init }), stalled()) : healthy(url, init));
    const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, discogs: { key: "k", secret: "s" }, invocation: new Invocation({ deadlineMs: 600 }) });
    expect(healthy.calls.filter((c) => c.url === TITLE_LOOKUP)).toHaveLength(1);
    expect(r.discogs.exchanges.some((e) => e.outcome === "deadline")).toBe(true);
    expect(r.discogs.complete).toBe(false);
    expect(r.coverage).toMatchObject({ complete: false, enrichmentIncomplete: true });
  });

  it("reports a store whose UCP profile or alternate document times out as an error, not cached, and rediscovered", async () => {
    const ALT = `https://${STORE}/poppy/1.0.json`;
    const poppy = { ...JSON.parse(fixture("platform-0.4.poppy.json")), supported_versions: { "1.0": ALT } };
    for (const [name, slowUrl, routes] of [
      ["UCP profile", UCP_URL, searchRoutes()],
      ["alternate document", ALT, { ...searchRoutes(), [POPPY_URL]: json(poppy) }],
    ] as const) {
      const cache = installCache();
      const healthy = fakeNet(routes);
      const net: Fetcher & { calls: { url: string }[] } = Object.assign(async (url: string, init: RequestInit) => (url === slowUrl ? (healthy.calls.push({ url, init }), stalled()) : healthy(url, init)), { calls: healthy.calls });
      for (const run of ["cold", "warm"]) {
        const r = await searchStores("Aja", [STORE], { fetcher: net, profileUrl: PROFILE, invocation: new Invocation({ upstreamTimeoutMs: 40 }) });
        expect(r.stores[0]!.status, `${name} ${run}`).toBe("error");
        expect(r.coverage.complete, `${name} ${run}`).toBe(true);
      }
      expect(net.calls.filter((c) => c.url === POPPY_URL), name).toHaveLength(2);
      expect(cache.puts.some((p) => p.key.includes("discovery")), name).toBe(false);
      vi.unstubAllGlobals();
    }
    const s = await runSample(async (url, init) => (url === ALT ? stalled() : fakeNet({ ...PLATFORM_ROUTES, [POPPY_URL]: json(poppy) })(url, init)), [STORE], new Date(), new Invocation({ upstreamTimeoutMs: 40 }));
    expect(s.verdicts.error).toBe(1);
    expect(s.coverage.complete).toBe(true);
  });

  it("publishes counters after the outer write is reserved, and a hit keeps the counters of the run that produced it", async () => {
    installCache();
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const w = worker();
    const path = `/api/inspect?domain=${STORE}&fallback=0.4`;
    const cold = await get(w.h, path);
    const n = w.inv.used;
    expect(cold.body.coverage).toMatchObject({ complete: true, requestsUsed: n, cacheOpsSkipped: w.inv.cacheSkipped });
    const warm = await get(w.h, path);
    expect(warm.res.headers.get("x-relay-cache")).toBe("hit");
    expect(warm.body.coverage).toEqual(cold.body.coverage);

    // One operation short: only the optional outer write is skipped, and the response says so.
    const cache = installCache();
    const tight = worker(() => new Invocation({ limit: n - 1 }));
    const r = await get(tight.h, path);
    expect(r.body.coverage).toMatchObject({ complete: true, stoppedBy: null, requestsUsed: n - 1, cacheOpsSkipped: 1 });
    expect(cache.puts.some((p) => p.key.includes("response-cache"))).toBe(false);
  });

  it("reports a capped catalog as capped and the response as complete, through the Worker", async () => {
    const cache = installCache();
    const big = { jsonrpc: "2.0", id: 1, result: { structuredContent: { ucp: { version: "2026-08-25" }, products: Array.from({ length: CATALOG_LIMITS.products + 5 }, (_, i) => ({ id: `gid://shop/Product/${i}`, title: "Steely Dan - Aja", variants: [{ id: `v${i}`, title: "Vinyl LP" }] })) } } };
    vi.stubGlobal("fetch", fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(big) }));
    const r = await get(worker().h, `/api/search?q=Aja&stores=${STORE}`);
    expect(r.body.stores[0]).toMatchObject({ status: "ok", capped: true });
    expect(r.body.coverage.complete).toBe(true);
    expect(r.res.headers.get("cache-control")).toMatch(/^public/);
    expect(cache.puts.some((p) => p.key.includes("/search?"))).toBe(true);
  });

  it("shows the sample page's partial line from coverage, even with no domain left out", () => {
    const src = /function samplePartial\(s\) \{[\s\S]*?\n\}/.exec(PAGE_HTML)![0];
    const samplePartial = new Function(`${src}; return samplePartial;`)() as (s: unknown) => string | null;
    expect(samplePartial({ coverage: { complete: true, domainsIncomplete: 0 } })).toBeNull();
    expect(samplePartial({ coverage: { complete: false, domainsIncomplete: 0 } })).toMatch(/^Partial: this request hit Relay's limits/);
    expect(samplePartial({ coverage: { complete: false, domainsIncomplete: 2 } })).toMatch(/^Partial: 2 domains were not inspected/);
  });
});

// ---------- Relay's own trace summaries vs upstream text ----------

describe("trace summaries are Relay's own; upstream values are checked before they are kept", () => {
  const OMITTED_TEXT = "[omitted: text from the store]";
  const traceOf = async (response: unknown) => {
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(response) }), profileUrl: PROFILE });
    const post = r.stores[0]!.exchanges.find((e) => e.method === "POST")!;
    return { r, text: json(r), trace: JSON.parse(post.body!) };
  };

  it("doesn't keep bracketed, credential-shaped or sensitive upstream values, and bounds the omitted-field names", async () => {
    const shortJwt = "eyJhbGciOiJF.eyJzdWIiOiJ4.c2lnbmF0dXJl";
    const { r, text, trace } = await traceOf({
      jsonrpc: "2.0",
      id: "[omitted: MARKER_ID]",
      result: {
        structuredContent: {
          ucp: { version: "[omitted: MARKER_V]", status: "sk_live_MARKERstatus012345" },
          messages: [{ code: "[omitted: MARKER_C]", type: "[1 content item, MARKER_T]", content: "MARKER_MC" }, { code: "sk_live_MARKERcode01234567" }, { code: shortJwt }],
          pagination: { limit: 20, has_more: true, access_token: 12345678, "[omitted: MARKER_P]": 1, cursor: "MARKER_CUR" },
          "[omitted: MARKER_K]": "MARKER_KV",
          sk_live_MARKERfield0123456: 1,
          ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`extra${i}`, `MARKER_X${i}`])),
        },
      },
    });
    expect(text).not.toContain("MARKER");
    expect(text).not.toContain("12345678");
    expect(text).not.toContain(shortJwt);
    // The id isn't Relay's request id (RELAY-006, MCP-04), so the store fails; its trace is still shown, sanitized.
    expect(r.stores[0]!.status).toBe("error");
    expect(trace.id).toBeUndefined();
    const sc = trace.result.structuredContent;
    expect(sc.ucp).toEqual({});
    expect(sc.messages).toEqual([{ content: OMITTED_TEXT }, { content: OMITTED_TEXT }, { content: OMITTED_TEXT }]);
    expect(sc.pagination).toEqual({ limit: 20, has_more: true });
    // Unsafe names are replaced, at most ten are listed, and none of the values are shown.
    expect(sc.omitted).toBe(`[14 other fields not shown: (a name Relay doesn't show), (a name Relay doesn't show), ${Array.from({ length: 8 }, (_, i) => `extra${i}`).join(", ")}, …]`);
  });

  it("still treats bracketed upstream text in a discovery document as untrusted", async () => {
    expect(redactValue({ a: OMITTED_TEXT, b: "[1 content item from a tool error, not shown]", c: '[omitted: "MARKER_Q"' })).toEqual({ a: EMBEDDED_INVALID, b: EMBEDDED_INVALID, c: EMBEDDED_INVALID });
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.note = `${OMITTED_TEXT} MARKER_FAKE`;
    ucp.ucp.summary = "[omitted: MARKER_FAKE2]";
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(r.text).not.toContain("MARKER");
    expect(r.text).toContain(EMBEDDED_INVALID);
  });

  it("keeps valid catalog content inspectable, structured or embedded in text", async () => {
    const doc = JSON.parse(fixture("platform.search.json"));
    const sc = { ...doc.result.structuredContent, pagination: { limit: 20, has_more: false } };
    for (const response of [{ jsonrpc: "2.0", id: 1, result: { structuredContent: sc } }, { jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: json(sc) }] } }]) {
      const { r, trace } = await traceOf(response);
      expect(r.stores[0]!.status).toBe("ok");
      expect(r.listings.length).toBeGreaterThan(0);
      expect(trace.id).toBe(1);
      const view = trace.result.structuredContent ?? trace.result.content[0].parsed;
      expect(view.ucp.version).toBe("2026-08-25");
      expect(view.products).toMatch(/^\[\d+ products, shown as listings\]$/);
      expect(view.pagination).toEqual({ limit: 20, has_more: false });
      if (trace.result.content) expect(trace.result).toMatchObject({ isError: false, content: [{ type: "text", text: "[JSON, shown parsed below]" }] });
    }
  });
});

// ---------- seven finite corrections: OAuth credentials, key context, names and paths, outcome codes,
// MCP diagnostic bounds, inspector timeouts, and final deadline boundaries ----------

const AS_URL = "https://accounts.platform.example/.well-known/oauth-authorization-server/authentication/1001";

describe("OAuth credential fields are protected and OAuth metadata stays visible", () => {
  it("hides authorization_code and code_verifier values of every type, natively and embedded, through the Worker and its cache", async () => {
    const cache = installCache();
    const as = JSON.parse(fixture("platform.as.json"));
    as.authorization_code = "q7opaqueAC";
    as.code_verifier = 98765432123;
    as.example = { authorization_code: ["q7opaqueARR"], code_verifier: { v: "q7opaqueOBJ" } };
    as.notes = json({ code_verifier: "q7opaqueEMB", auth_code: "q7opaqueAUTH" });
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [AS_URL]: json(as) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const outer = cache.puts.filter((p) => p.key.includes("/inspect?"));
    expect(outer).toHaveLength(1);
    for (const text of [r.text, outer[0]!.body]) {
      expect(text).not.toContain("q7opaque");
      expect(text).not.toContain("98765432123");
      // Public OAuth metadata, including the grant named authorization_code and the PKCE method, stays.
      expect(text).toContain("authentication/1001/oauth/token");
      expect(text).toContain("authentication/1001/oauth/authorize");
      expect(text).toContain("dev.ucp.shopping.catalog.search:read");
      expect(text).toContain("refresh_token");
      expect(text).toContain("S256");
    }
    const shown = JSON.parse((r.body.steps as { exchanges: { url: string; body?: string }[] }[]).flatMap((s) => s.exchanges).find((e) => e.url === AS_URL)!.body!);
    expect(shown.grant_types_supported).toContain("authorization_code");
    expect(shown.code_challenge_methods_supported).toEqual(["S256"]);
    expect(shown.authorization_code).toBe("[redacted]");
    expect(shown.code_verifier).toBe("[redacted]");
  });
});

describe("embedded key objects keep their key context", () => {
  it("hides private and symmetric members of malformed keys, native or embedded in a string, and keeps public members and ordinary q", async () => {
    const cache = installCache();
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    ucp.ucp.key_native = { signing_key: { d: "q7nativeD" }, keys: [{ k: "q7nativeK" }] };
    ucp.ucp.key_text = {
      signing_key: json({ d: "q7embedD" }),
      keys: [json({ k: "q7embedK" })],
      nested: { jwks: json({ keys: [{ k: "q7embedNK" }] }) },
      jwk: json({ crv: "P-256", x: "PUBLICXEMB", d: "q7embedD2" }),
      search: json({ q: "Aja-public", page: 2 }),
    };
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [UCP_URL]: json(ucp) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const outer = cache.puts.filter((p) => p.key.includes("/inspect?"));
    expect(outer).toHaveLength(1);
    for (const text of [r.text, outer[0]!.body]) {
      expect(text).not.toContain("q7native");
      expect(text).not.toContain("q7embed");
      expect(text).toContain("PUBLICXEMB");
      expect(text).toContain("Aja-public");
    }
  });
});

describe("diagnostic names and URL paths don't carry recognizable credentials", () => {
  it("leaves out object names that carry a credential or URL userinfo, and keeps ordinary names", () => {
    const out = JSON.stringify(redactValue({ sk_live_MARKERname0123456789: 1, "https://u:MARKERpw@h.example/x": 2, "dev.ucp.shopping": 3, "orders:read": "See your orders" }));
    expect(out).not.toContain("MARKER");
    expect(out).toContain('"dev.ucp.shopping":3');
    expect(out).toContain('"orders:read":"See your orders"');
    expect(nameOf("u:MARKERpw@h.example")).toBe("(a name Relay doesn't show)");
    expect(nameOf("dev.ucp.shopping.catalog.search")).toBe("dev.ucp.shopping.catalog.search");
  });

  it("withholds credential path segments, including percent-encoded ones, and keeps ordinary paths", () => {
    for (const raw of ["https://example.com/files/sk_live_MARKERpath0123456789/poppy.json", "https://example.com/files/%73k_live_MARKERenc0123456789/poppy.json"]) {
      const shown = displayUrl(raw);
      expect(shown, raw).not.toContain("MARKER");
      expect(shown, raw).toMatch(/^https:\/\/example\.com\/files\/.+\/poppy\.json$/);
    }
    for (const ok of ["https://www.records.example/products/steely-dan-aja-1977", "https://accounts.platform.example/authentication/1001/oauth/token", `${MCP}?shop=records`]) expect(displayUrl(ok)).toBe(ok);
  });

  it("keeps credential path segments out of Location headers and exchange URLs through the Worker, and routing still works", async () => {
    const cache = installCache();
    const as = JSON.parse(fixture("platform.as.json"));
    as["sk_live_MARKERasname0123456789"] = "x";
    const routes: Record<string, Route> = { ...searchRoutes(), [AS_URL]: json(as) };
    routes["https://example.com/.well-known/poppy.json"] = { status: 302, headers: { location: "/files/%73k_live_MARKERloc0123456789/poppy.json" } };
    vi.stubGlobal("fetch", fakeNet(routes));
    const w = worker();
    const redirected = await get(w.h, "/api/inspect?domain=example.com");
    const platform = await get(w.h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    for (const text of [redirected.text, platform.text, ...cache.puts.map((p) => p.body)]) expect(text).not.toContain("MARKER");
    expect(redirected.text).toContain("https://example.com/files/");
    expect(platform.body.verdict).toBe("usable");
    const searched = await get(w.h, `/api/search?q=Aja&stores=${STORE}`);
    expect(searched.body.stores[0].status).toBe("ok");
  });

  it("shows only supported pagination fields and safe omitted names in catalog traces", async () => {
    const doc = JSON.parse(fixture("platform.search.json"));
    doc.result.structuredContent.pagination = { limit: 20, total: 40, offset: 0, has_more: true, access_token_ttl: 3600, session_count: 7, foo: 2, cursor: "abc" };
    doc.result.structuredContent["u:MARKERpw@h.example"] = 1;
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(doc) }), profileUrl: PROFILE });
    const trace = JSON.parse(r.stores[0]!.exchanges.find((e) => e.method === "POST")!.body!);
    expect(trace.result.structuredContent.pagination).toEqual({ limit: 20, total: 40, offset: 0, has_more: true });
    expect(json(r)).not.toContain("MARKER");
    expect(trace.result.structuredContent.omitted).toContain("(a name Relay doesn't show)");
    expect(r.listings.length).toBeGreaterThan(0);
  });
});

describe("one outcome-code policy for notes, traces and the cache", () => {
  const OTHER = "other.example";
  const OTHER_PLATFORM = "other-platform.example";
  const errorBody = { ucp: { version: "2026-08-25", status: "error" }, messages: [{ type: "error", code: "sk_live_MARKERucp0123456789" }, { type: "error", code: "out_of_stock" }] };
  for (const [form, response] of [
    ["structured", { jsonrpc: "2.0", id: 1, result: { structuredContent: errorBody } }],
    ["text", { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: json(errorBody) }] } }],
  ] as const) {
    it(`keeps credential-shaped UCP codes out of the store note, trace and outer cache (${form} error)`, async () => {
      const cache = installCache();
      vi.stubGlobal("fetch", fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(response), ...routesFor(OTHER, OTHER_PLATFORM) }));
      const r = await get(worker().h, `/api/search?q=Aja&stores=${STORE},${OTHER}`);
      const store = r.body.stores.find((s: { store: string }) => s.store === STORE);
      expect(store.note).toBe("UCP error: out_of_stock");
      expect(r.body.stores.find((s: { store: string }) => s.store === OTHER).status).toBe("ok");
      expect(r.body.listings.length).toBeGreaterThan(0);
      expect(r.body.coverage.complete).toBe(true);
      const outer = cache.puts.filter((p) => p.key.includes("/search?"));
      expect(outer).toHaveLength(1);
      for (const text of [r.text, outer[0]!.body]) {
        expect(text).not.toContain("MARKER");
        expect(text).toContain("out_of_stock");
      }
    });
  }
});

describe("MCP diagnostic text is bounded before it is parsed", () => {
  const sc = () => JSON.parse(fixture("platform.search.json")).result.structuredContent;
  it("doesn't parse overlong or over-deep diagnostic text, and still extracts the structured catalog", async () => {
    const long = json({ ucp: { version: "2026-08-25" }, pad: "x".repeat(MAX_EMBEDDED_CHARS) });
    const deep = `${'{"a":'.repeat(62)}1${"}".repeat(62)}`;
    const parse = vi.spyOn(JSON, "parse");
    const response = { jsonrpc: "2.0", id: 1, result: { structuredContent: sc(), content: [{ type: "text", text: long }, { type: "text", text: deep }, { type: "text", text: json({ note: "shallow-public" }) }] } };
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json(response) }), profileUrl: PROFILE });
    expect(parse.mock.calls.some(([t]) => t === long || t === deep)).toBe(false);
    parse.mockRestore();
    const trace = JSON.parse(r.stores[0]!.exchanges.find((e) => e.method === "POST")!.body!);
    expect(trace.result.content[0]).toEqual({ type: "text", text: EMBEDDED_TOO_LONG });
    expect(trace.result.content[1]).toEqual({ type: "text", text: EMBEDDED_TOO_DEEP });
    expect(trace.result.content[2].text).toBe("[JSON, shown parsed below]");
    expect(r.listings.length).toBeGreaterThan(0);
  });

  it("still extracts a legitimate catalog larger than the diagnostic limit from text content", async () => {
    const big = sc();
    big.products = Array.from({ length: 40 }, (_, i) => ({ ...big.products[0], id: `gid://shop/Product/${i + 1}`, description: { plain: "Original 1977 US pressing. ".repeat(20) } }));
    const text = json(big);
    expect(text.length).toBeGreaterThan(MAX_EMBEDDED_CHARS);
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet({ ...PLATFORM_ROUTES, [MCP]: json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }) }), profileUrl: PROFILE });
    expect(r.stores[0]!.status).toBe("ok");
    expect(r.listings.length).toBeGreaterThan(0);
    const trace = JSON.parse(r.stores[0]!.exchanges.find((e) => e.method === "POST")!.body!);
    expect(trace.result.content[0].text).toBe(EMBEDDED_TOO_LONG);
  });
});

describe("a direct inspection whose discovery timed out is a transient error", () => {
  const ALT = `https://${STORE}/poppy/1.0.json`;
  const poppy = () => ({ ...JSON.parse(fixture("platform-0.4.poppy.json")), supported_versions: { "1.0": ALT } });

  it("reports an alternate-document or UCP timeout as an error with its trace, no-store and not cached, and retries warm", async () => {
    for (const [name, slowUrl, path] of [
      ["alternate document", ALT, `/api/inspect?domain=${STORE}`],
      ["UCP profile", UCP_URL, `/api/inspect?domain=${STORE}&fallback=0.4`],
    ] as const) {
      const cache = installCache();
      const healthy = fakeNet({ ...searchRoutes(), [POPPY_URL]: json(poppy()) });
      const net: Fetcher = async (url, init) => (url === slowUrl ? (healthy.calls.push({ url, init }), stalled()) : healthy(url, init));
      vi.stubGlobal("fetch", net);
      const w = worker(() => new Invocation({ upstreamTimeoutMs: 40 }));
      for (const run of ["cold", "warm"]) {
        const r = await get(w.h, path);
        expect(r.body.verdict, `${name} ${run}`).toBe("error");
        expect(r.body.coverage.stoppedBy, `${name} ${run}`).toBeNull();
        expect(r.res.headers.get("cache-control"), `${name} ${run}`).toBe("no-store");
        expect(r.res.headers.get("x-relay-cache"), `${name} ${run}`).toBe("miss");
        expect((r.body.steps as { exchanges: { outcome?: string }[] }[]).some((s) => s.exchanges.some((e) => e.outcome === "timeout")), `${name} ${run}`).toBe(true);
      }
      expect(healthy.calls.filter((c) => c.url === POPPY_URL), name).toHaveLength(2);
      expect(cache.puts.some((p) => p.key.includes("/inspect?")), name).toBe(false);
      vi.unstubAllGlobals();
    }
  });

  it("still caches and reuses a definitive verdict", async () => {
    const cache = installCache();
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [POPPY_URL]: json(poppy()), [ALT]: { status: 404, body: "Not found" } }));
    const w = worker();
    const cold = await get(w.h, `/api/inspect?domain=${STORE}`);
    expect(cold.body.verdict).toBe("not-usable");
    expect(cold.res.headers.get("cache-control")).toMatch(/^public/);
    expect(cache.puts.some((p) => p.key.includes("/inspect?"))).toBe(true);
    const warm = await get(w.h, `/api/inspect?domain=${STORE}`);
    expect(warm.res.headers.get("x-relay-cache")).toBe("hit");
  });
});

describe("final deadline boundaries", () => {
  /** An invocation whose clock crosses the deadline right after the nth cache reservation. */
  const crossesAfter = (n: number) => {
    const inv = new Invocation();
    let ops = 0;
    let crossed = false;
    const expired = inv.expired.bind(inv);
    const cacheOp = inv.cacheOp.bind(inv);
    inv.expired = () => crossed || expired();
    inv.cacheOp = () => {
      const ok = cacheOp();
      if (ok && ++ops === n) crossed = true;
      return ok;
    };
    return inv;
  };

  it("doesn't decode an inner entry when the deadline passes during its body read", async () => {
    // Pre-match and post-match liveness hold; liveness fails only after the body is read.
    const live = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    const parse = vi.spyOn(JSON, "parse");
    let read = false;
    const stored = installCache();
    const match = stored.match.bind(stored);
    stored.match = async (req: Request) => {
      const hit = await match(req);
      if (!hit) return hit;
      const body = await hit.text();
      return new Response(new ReadableStream<Uint8Array>({ pull(c) { read = true; c.enqueue(new TextEncoder().encode(body)); c.close(); } }, { highWaterMark: 0 }));
    };
    stored.store.set(`https://cache.relay.internal/${encodeURIComponent("k")}`, { body: json({ v: "LATE_DECODE" }), headers: [] });
    expect(await getJson("k", { live })).toBeNull();
    // The body-read boundary was reached: pre-match and post-match liveness held, the body was read.
    expect(read).toBe(true);
    expect(live).toHaveBeenCalledTimes(3);
    expect(parse.mock.calls.some(([t]) => String(t).includes("LATE_DECODE"))).toBe(false);
    parse.mockRestore();
    expect(await getJson("k", { live: () => true })).toEqual({ v: "LATE_DECODE" });
  });

  it("doesn't start an inner write when the deadline passes after it was reserved", async () => {
    const cache = installCache();
    await putJson("k", { v: 1 }, 60, { live: () => false });
    expect(cache.puts).toHaveLength(0);
    await putJson("k", { v: 1 }, 60, { live: () => true });
    expect(cache.puts).toHaveLength(1);
    // Through search: the discovery write is the second cache reservation.
    const c2 = installCache();
    const r = await searchStores("Aja", [STORE], { fetcher: fakeNet(searchRoutes()), profileUrl: PROFILE, invocation: crossesAfter(2) });
    expect(r.stores[0]!.status).toBe("ok");
    expect(c2.puts.some((p) => p.key.includes("discovery"))).toBe(false);
  });

  it("doesn't start the outer write when the deadline passes after it was reserved, and still answers", async () => {
    const cache = installCache();
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const r = await get(worker(() => crossesAfter(2)).h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(r.res.status).toBe(200);
    expect(r.body.verdict).toBe("usable");
    expect(cache.puts.some((p) => p.key.includes("response-cache"))).toBe(false);
    // On time, the same request is written.
    const onTime = installCache();
    await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    expect(onTime.puts.some((p) => p.key.includes("response-cache"))).toBe(true);
  });

  it("cancels the body of an outer match that arrives after the deadline", async () => {
    let cancelled = false;
    const late = () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}), cancel: () => { cancelled = true; } }), { headers: { "content-type": "application/json", "x-relay-complete": "1" } });
    vi.stubGlobal("caches", { default: { match: async (req: Request) => (req.url.includes("response-cache") ? (await sleep(150), late()) : undefined), put: async () => {} } });
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    const r = await get(worker(() => new Invocation({ deadlineMs: 80 })).h, `/api/search?q=Aja&stores=${STORE}`);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    await sleep(250);
    expect(cancelled).toBe(true);
  });
});

// ---------- completion patch: URL publication, inner-cache deadline boundaries, outer namespace ----------

describe("every recognized URL is shown under one display policy", () => {
  const ENC_TOKEN = "https://accounts.platform.example/authentication/1001/oauth/%73k_live_MARKERtokenc0123456789/token";
  const DOTTED_CHANNEL = "https://www.records.example/join/sk_live_MARKERchan0123456789/../session";
  const DOTTED_ENC_CHANNEL = "https://www.records.example/apis/%73k_live_MARKERchenc0123456789/../catalog";
  const SAFE_CHANNEL = "https://www.records.example/api/v1/catalog";

  it("withholds a percent-encoded credential in a URL without @, ? or # in text, and one removed by normalization", () => {
    expect(JSON.stringify(redactValue({ token_endpoint: ENC_TOKEN }))).not.toContain("MARKER");
    for (const raw of [DOTTED_CHANNEL, DOTTED_ENC_CHANNEL]) expect(displayUrl(raw), raw).not.toContain("MARKER");
    expect(displayUrl(DOTTED_CHANNEL)).toBe("https://www.records.example/join/session");
    // Ordinary URLs, including OAuth endpoints and a query that routing depends on, read as written.
    for (const ok of [SAFE_CHANNEL, "https://accounts.platform.example/authentication/1001/oauth/token", `${MCP}?shop=records`, "https://Www.Records.example/Path"]) {
      expect(displayUrl(ok)).toBe(ok);
      expect(JSON.stringify(redactValue({ endpoint_url: ok }))).toContain(ok);
    }
  });

  it("keeps both bypasses out of the Worker's inspect response and its outer cache write, and keeps safe URLs", async () => {
    const cache = installCache();
    const as = JSON.parse(fixture("platform.as.json"));
    as.token_endpoint = ENC_TOKEN;
    const poppy = JSON.parse(fixture("platform-0.4.poppy.json"));
    poppy.web = { browser_session_endpoint: DOTTED_CHANNEL };
    poppy.apis = [{ type: "x-catalog", url: DOTTED_ENC_CHANNEL, description: "Catalog" }, { type: "x-public", url: SAFE_CHANNEL, description: "Public" }];
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [AS_URL]: json(as), [POPPY_URL]: json(poppy) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const outer = cache.puts.filter((p) => p.key.includes("/inspect?"));
    expect(outer).toHaveLength(1);
    for (const text of [r.text, outer[0]!.body]) {
      expect(text).not.toContain("MARKER");
      expect(text).not.toContain("%73k_live_");
      expect(text).toContain("authentication/1001/oauth/authorize");
      expect(text).toContain("authentication/1001/oauth/revoke");
      expect(text).toContain(SAFE_CHANNEL);
    }
    const urls = (r.body.channels as { url?: string }[]).map((c) => c.url);
    expect(urls).toContain(SAFE_CHANNEL);
    expect(urls).toContain("https://www.records.example/join/session");
    // Routing is unaffected: the same store still searches.
    const searched = await get(worker().h, `/api/search?q=Aja&stores=${STORE}`);
    expect(searched.body.stores[0].status).toBe("ok");
  });
});

describe("inner cache operations check the deadline immediately before they start", () => {
  it("doesn't start an inner match for an expired invocation, and does on time", async () => {
    const cache = installCache();
    cache.store.set(`https://cache.relay.internal/${encodeURIComponent("k")}`, { body: json({ v: 1 }), headers: [] });
    expect(await getJson("k", { live: () => false })).toBeNull();
    expect(cache.ops).toBe(0);
    expect(await getJson("k", { live: () => true })).toEqual({ v: 1 });
    expect(cache.ops).toBe(1);
  });

  it("doesn't start the discovery match when the deadline passes right after its reservation", async () => {
    const cache = installCache();
    const inv = new Invocation();
    let crossed = false;
    const expired = inv.expired.bind(inv);
    const cacheOp = inv.cacheOp.bind(inv);
    inv.expired = () => crossed || expired();
    inv.cacheOp = () => {
      const ok = cacheOp();
      if (ok) crossed = true;
      return ok;
    };
    await searchStores("Aja", [STORE], { fetcher: fakeNet(searchRoutes()), profileUrl: PROFILE, invocation: inv });
    expect(cache.matched.some((k) => k.includes(encodeURIComponent("discovery:")))).toBe(false);
  });

  it("doesn't put an entry when the deadline passes while the write is prepared, and disposes of the prepared body", async () => {
    const cache = installCache();
    let expired = false;
    const prepared: Response[] = [];
    const Real = Response;
    vi.stubGlobal("Response", class extends Real {
      constructor(...args: ConstructorParameters<typeof Response>) {
        super(...args);
        prepared.push(this);
        expired = true;
      }
    });
    await putJson("k", { v: 1 }, 60, { live: () => !expired });
    vi.stubGlobal("Response", Real);
    expect(cache.puts).toHaveLength(0);
    expect(prepared).toHaveLength(1);
    // The prepared body was cancelled, so it is no longer readable.
    expect(prepared[0]!.bodyUsed).toBe(true);
    // On time, the write happens.
    await putJson("k", { v: 1 }, 60, { live: () => true });
    expect(cache.puts).toHaveLength(1);
  });
});

describe("the outer response cache has its own namespace for this revision", () => {
  it("doesn't reuse an entry under the previous v6 key, writes a fresh one under v7, and serves that", async () => {
    const path = `/api/inspect?domain=${STORE}&fallback=0.4`;
    const key = cacheKey(new URL(`https://relay.test${path}`), "inspect", { domain: STORE, fallback: "0.4" }).url;
    const prior = key.replace("response-cache.relay.internal/v7/", "response-cache.relay.internal/v6/");
    // A complete entry as an earlier producer wrote it, with output the current rules wouldn't produce.
    const seed = installCache();
    vi.stubGlobal("fetch", fakeNet(searchRoutes()));
    await get(worker().h, path);
    const written = seed.puts.find((p) => p.key.includes("/inspect?"))!;
    const body = JSON.parse(written.body);
    body.headline = "PRIOR_V5_MARKER";
    const cache = installCache();
    cache.store.set(prior, { body: json(body), headers: [...written.headers.entries()] });
    const w = worker();
    const cold = await get(w.h, path);
    expect(cold.text).not.toContain("PRIOR_V5_MARKER");
    expect(key).toContain("response-cache.relay.internal/v7/");
    expect(cold.res.headers.get("x-relay-cache")).toBe("miss");
    expect(cold.body.verdict).toBe("usable");
    expect(cache.puts.filter((p) => p.key.includes("/inspect?")).map((p) => p.key)).toEqual([key]);
    const warm = await get(w.h, path);
    expect(warm.res.headers.get("x-relay-cache")).toBe("hit");
    expect(warm.text).not.toContain("PRIOR_V5_MARKER");
    expect(warm.body.verdict).toBe("usable");
  });
});

// ---------- fail-closed URL display when percent-decoding fails ----------

describe("a diagnostic URL that can't be fully decoded is withheld", () => {
  const MAL_TOKEN = "https://accounts.platform.example/authentication/1001/oauth/%73k_live_MARKERmal0123456789%ZZ/token";
  const MAL_REMOVED = "https://www.records.example/join/%73k_live_MARKERmrm0123456789%ZZ/../session";
  const MAL_ELSEWHERE = "https://www.records.example/apis/%73k_live_MARKERmel0123456789/../%E0%A4%A/catalog";
  const SAFE_CHANNEL = "https://www.records.example/api/v1/catalog";

  it("never returns raw or canonical text it couldn't decode, and keeps decodable ordinary URLs", () => {
    for (const raw of [MAL_TOKEN, MAL_REMOVED, MAL_ELSEWHERE]) {
      const shown = displayUrl(raw);
      expect(shown, raw).not.toContain("MARKER");
      expect(shown, raw).toBe(URL_NOT_CHECKED);
      expect(JSON.stringify(redactValue({ token_endpoint: raw })), raw).not.toContain("MARKER");
    }
    for (const ok of [SAFE_CHANNEL, "https://accounts.platform.example/authentication/1001/oauth/token", "https://www.records.example/search/steely%20dan", `${MCP}?shop=records`]) expect(displayUrl(ok)).toBe(ok);
  });

  it("keeps them out of the Worker's inspect response and outer cache write, and keeps safe URLs", async () => {
    const cache = installCache();
    const as = JSON.parse(fixture("platform.as.json"));
    as.token_endpoint = MAL_TOKEN;
    const poppy = JSON.parse(fixture("platform-0.4.poppy.json"));
    poppy.web = { browser_session_endpoint: MAL_REMOVED };
    poppy.apis = [{ type: "x-catalog", url: MAL_ELSEWHERE, description: "Catalog" }, { type: "x-public", url: SAFE_CHANNEL, description: "Public" }];
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [AS_URL]: json(as), [POPPY_URL]: json(poppy) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const outer = cache.puts.filter((p) => p.key.includes("/inspect?"));
    expect(outer).toHaveLength(1);
    for (const text of [r.text, outer[0]!.body]) {
      expect(text).not.toContain("MARKER");
      expect(text).not.toContain("%73k_live_");
      expect(text).toContain("authentication/1001/oauth/authorize");
      expect(text).toContain("authentication/1001/oauth/revoke");
      expect(text).toContain(SAFE_CHANNEL);
    }
    expect((r.body.channels as { url?: string }[]).map((c) => c.url)).toContain(SAFE_CHANNEL);
  });
});

describe("a field name that can't be fully decoded is left out", () => {
  const MAL_NAME = "%73k_live_MARKERfld0123456789%ZZ";

  it("leaves out the name and its value, and keeps ordinary names", () => {
    const out = JSON.stringify(redactValue({ [MAL_NAME]: "q7fieldvalue", "dev.ucp.shopping": 3, "orders:read": "See your orders", "100%25": 1 }));
    expect(out).not.toContain("MARKER");
    expect(out).not.toContain("q7fieldvalue");
    expect(out).toContain(`"(names not shown)":"[1 field with a name Relay doesn't show]"`);
    expect(out).toContain('"dev.ucp.shopping":3');
    expect(out).toContain('"orders:read":"See your orders"');
    expect(out).toContain('"100%25":1');
  });

  it("keeps it out of the Worker's inspect response and outer cache write, and keeps OAuth metadata", async () => {
    const cache = installCache();
    const as = JSON.parse(fixture("platform.as.json"));
    as[MAL_NAME] = "q7fieldvalue";
    vi.stubGlobal("fetch", fakeNet({ ...searchRoutes(), [AS_URL]: json(as) }));
    const r = await get(worker().h, `/api/inspect?domain=${STORE}&fallback=0.4`);
    const outer = cache.puts.filter((p) => p.key.includes("/inspect?"));
    expect(outer).toHaveLength(1);
    for (const text of [r.text, outer[0]!.body]) {
      expect(text).not.toContain("MARKER");
      expect(text).not.toContain("%73k_live_");
      expect(text).not.toContain("q7fieldvalue");
      expect(text).toContain("authentication/1001/oauth/token");
      expect(text).toContain("grant_types_supported");
    }
    const shown = JSON.parse((r.body.steps as { exchanges: { url: string; body?: string }[] }[]).flatMap((s) => s.exchanges).find((e) => e.url === AS_URL)!.body!);
    expect(shown["(names not shown)"]).toBe("[1 field with a name Relay doesn't show]");
    expect(shown.code_challenge_methods_supported).toEqual(["S256"]);
  });
});
