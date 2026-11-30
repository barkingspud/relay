import { describe, expect, it } from "vitest";
import { extractResult, gradeIn, parseQuery, parseRpcBody, searchStores } from "../src/search";
import { fakeNet, fixture, PLATFORM_ROUTES } from "./helpers";

const MCP = "https://records.platform.example/api/ucp/mcp";
const PROFILE = "https://relay.test/ucp/profile.json";

describe("parseQuery", () => {
  it("splits a crate digger's request into search text, price, grade, and hints", () => {
    const q = parseQuery("Aja, original US, VG+, under $40");
    expect(q.text).toBe("Aja");
    expect(q.maxPriceMinor).toBe(4000);
    expect(q.minGrade).toBe("VG+");
    expect(q.hints).toEqual(["original", "US"]);
  });

  it("keeps plain searches as they are", () => {
    expect(parseQuery("Kind of Blue").text).toBe("Kind of Blue");
  });
});

describe("gradeIn", () => {
  it("prefers the media grade when labelled", () => {
    expect(gradeIn("Media: VG+ Sleeve: VG")).toBe("VG+");
    expect(gradeIn("Vinyl condition - Near Mint")).toBe("NM");
    expect(gradeIn("Sealed, never played")).toBeNull();
  });
});

describe("JSON-RPC responses", () => {
  it("reads the matching response event of an SSE response", () => {
    const body = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"ucp":{"version":"2026-08-25"},"products":[]}}}\n\n';
    expect(extractResult(parseRpcBody(body, "text/event-stream", 1), 1)).toMatchObject({ ok: true });
  });

  it("reads catalog JSON from a text content block", () => {
    const json = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"ucp":{"version":"2026-08-25"},"products":[]}' }] } };
    expect(extractResult(json, 1)).toMatchObject({ ok: true, data: { products: [] } });
  });

  it("surfaces JSON-RPC and UCP errors", () => {
    expect(extractResult({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "invalid_profile_url" } }, 1)).toMatchObject({ ok: false, error: "The store answered with JSON-RPC error -32001." });
    // Free-form message content isn't passed through; short machine codes are.
    expect(extractResult({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ucp: { status: "error" }, messages: [{ content: "nope" }] } } }, 1)).toMatchObject({ ok: false, error: "UCP error" });
    expect(extractResult({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ucp: { status: "error" }, messages: [{ code: "invalid_query", content: "nope" }] } } }, 1)).toMatchObject({ ok: false, error: "UCP error: invalid_query" });
  });
});

describe("searchStores", () => {
  const routes = () => ({ ...PLATFORM_ROUTES, [MCP]: fixture("platform.search.json") });

  it("finds the pressing through the 0.4 fallback and filters by price and grade", async () => {
    const net = fakeNet(routes());
    const r = await searchStores("Aja, original US, VG+, under $40", ["www.records.example"], { fetcher: net, profileUrl: PROFILE });
    const store = r.stores[0]!;
    expect(store.status).toBe("ok");
    expect(store.discovery.fallback).toBe(true);
    // Signed-out search skips issuer discovery, so the sign-in-only UCP rules aren't checked here.
    expect(store.discovery.signedOutOnly).toBe(false);
    // $90 NM is over budget; G+ is below VG+. The original that matches comes before the cheaper reissue.
    expect(r.listings.map((l) => l.productId)).toEqual(["gid://shop/Product/1", "gid://shop/Product/2"]);
    const orig = r.listings.find((l) => l.productId === "gid://shop/Product/1")!;
    expect(orig.matched).toEqual(["VG+ (wanted VG+ or better)", "original", "US"]);
    expect(orig.barcodes).toEqual(["076732100614"]);
    const reissue = r.listings.find((l) => l.productId === "gid://shop/Product/2")!;
    expect(reissue.missed).toContain("original");
    expect(r.discogs.enabled).toBe(false);
    expect(orig.discogs?.how).toBe("search-link");
    // The fallback link keeps the artist, so two records with the same title don't share a search.
    expect(decodeURIComponent(orig.discogs!.url)).toMatch(/q=.+ .+/);
  });

  it("sends a signed-out UCP search: profile named, no token, no Session header", async () => {
    const net = fakeNet(routes());
    await searchStores("Aja under $40", ["www.records.example"], { fetcher: net, profileUrl: PROFILE });
    const call = net.calls.find((c) => c.url === MCP)!;
    expect(call.init.method).toBe("POST");
    const headers = new Headers(call.init.headers);
    expect(headers.get("ucp-agent")).toBe(`profile="${PROFILE}"`);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("poppy-session")).toBe(false);
    // Issuer discovery is skipped, to stay inside the Workers request limit across many stores.
    expect(net.calls.some((c) => c.url.includes("oauth-protected-resource") || c.url.includes("oauth-authorization-server"))).toBe(false);
    const body = JSON.parse(String(call.init.body));
    expect(body.params.name).toBe("search_catalog");
    expect(body.params.arguments.meta["ucp-agent"].profile).toBe(PROFILE);
    expect(body.params.arguments.catalog).toMatchObject({ query: "Aja", filters: { price: { max: 4000 } } });
  });

  it("matches Discogs by barcode first when Relay's app key is set", async () => {
    const net = fakeNet({
      ...routes(),
      "https://api.discogs.com/database/search?barcode=076732100614&type=release&per_page=3": JSON.stringify({ results: [{ id: 1234567, title: "Steely Dan - Aja" }] }),
    });
    const r = await searchStores("Aja under $40", ["www.records.example"], { fetcher: net, profileUrl: PROFILE, discogs: { key: "k3y", secret: "s3cret" } });
    const orig = r.listings.find((l) => l.productId === "gid://shop/Product/1")!;
    expect(orig.discogs).toMatchObject({ releaseId: 1234567, how: "barcode" });
    const discogsCall = net.calls.find((c) => c.url.startsWith("https://api.discogs.com"))!;
    expect(new Headers(discogsCall.init.headers).get("authorization")).toBe("Discogs key=k3y, secret=s3cret");
    expect(JSON.stringify(r)).not.toContain("s3cret");
  });

  it("reports stores without poppy.json instead of failing the search", async () => {
    const r = await searchStores("Aja", ["nothing.example"], { fetcher: fakeNet({}), profileUrl: PROFILE });
    expect(r.stores[0]).toMatchObject({ status: "no-poppy" });
    expect(r.listings).toEqual([]);
  });
});

describe("platform profile", () => {
  it("declares the catalog capabilities Relay uses, and nothing to pay or check out with", async () => {
    const { platformProfile } = await import("../src/search");
    const p = platformProfile().ucp;
    expect(Object.keys(p.capabilities).sort()).toEqual(["dev.ucp.common.ask", "dev.ucp.shopping.catalog.lookup", "dev.ucp.shopping.catalog.search"]);
    expect(p.payment_handlers).toEqual({});
    expect(p.services["dev.ucp.shopping"][0]!.transport).toBe("mcp");
  });
});

describe("toListings relevance", () => {
  const prod = (title: string, extra: Record<string, unknown> = {}) => ({
    id: title,
    title,
    description: { plain: "Originally released in 1977." },
    variants: [{ id: `${title}/v`, title: "Default Title", price: { amount: 2500, currency: "USD" } }],
    ...extra,
  });
  it("keeps records whose title has every search word, and drops merch, digital, and CDs", async () => {
    const { toListings } = await import("../src/search");
    const data = {
      products: [
        prod("Steely Dan - Aja [Vinyl]"),
        prod("Steely Dan - Aja [CD]"),
        prod("Aja T-Shirt"),
        prod("Aja (MP3 download)"),
        prod("Acid T-Shirt"),
        prod("Kind of Blue LP"),
      ],
    };
    const out = toListings(data, "s", "S", parseQuery("Aja original"));
    expect(out.map((l) => l.title)).toEqual(["Steely Dan - Aja [Vinyl]"]);
    // "Originally released" in a description doesn't make a reissue an original.
    expect(out[0]!.missed).toContain("original");
  });

  it("keeps CDs when the search asks for one, and collapses variants to the cheapest", async () => {
    const { toListings } = await import("../src/search");
    const data = {
      products: [
        {
          id: "p",
          title: "Steely Dan - Aja",
          variants: [
            { id: "lp", title: "Vinyl LP", price: { amount: 3000, currency: "USD" } },
            { id: "lp2", title: "Vinyl LP (used)", price: { amount: 1800, currency: "USD" } },
            { id: "cd", title: "CD", price: { amount: 1200, currency: "USD" } },
          ],
        },
      ],
    };
    expect(toListings(data, "s", "S", parseQuery("Aja")).map((l) => l.variantId)).toEqual(["lp2"]);
    expect(toListings(data, "s", "S", parseQuery("Aja CD")).map((l) => l.variantId)).toEqual(["cd"]);
  });
});

describe("ranking", () => {
  it("puts exact titles before loose word matches, and drops video", async () => {
    const { toListings, titleIs } = await import("../src/search");
    const want = ["kind", "blue"];
    expect(titleIs("Miles Davis - Kind of Blue [180 Gram]", want)).toBe(true);
    expect(titleIs("Winter - What Kind Of Blue Are You? [LP]", want)).toBe(false);
    expect(titleIs("Aja LP", ["aja"])).toBe(true);
    expect(titleIs("Aja Monet - Color of Rain", ["aja"])).toBe(false);
    const p = (title: string) => ({ id: title, title, variants: [{ id: title, price: { amount: 2000, currency: "USD" } }] });
    const out = toListings({ products: [p("Alexandre Aja - High Tension [DVD]"), p("Aja Monet - Color of Rain [Vinyl]"), p("Steely Dan - Aja [Vinyl]")] }, "s", "S", parseQuery("Aja"));
    expect(out.map((l) => [l.title, l.exactTitle])).toEqual([
      ["Aja Monet - Color of Rain [Vinyl]", false],
      ["Steely Dan - Aja [Vinyl]", true],
    ]);
  });
});

describe("Discogs inputs", () => {
  it("splits store titles into artist and release title", async () => {
    const { splitArtistTitle } = await import("../src/search");
    expect(splitArtistTitle("Miles Davis - Kind of Blue [180 Gram]")).toEqual({ artist: "Miles Davis", title: "Kind of Blue" });
    expect(splitArtistTitle("Steely Dan: Aja (180g Analog Remaster) Vinyl LP")).toEqual({ artist: "Steely Dan", title: "Aja" });
    expect(splitArtistTitle("Miles Davis - Kind Of Blue/2LP/Orig & Corrected [Vinyl]")).toEqual({ artist: "Miles Davis", title: "Kind Of Blue" });
    expect(splitArtistTitle("Aja LP")).toEqual({ artist: null, title: "Aja" });
  });

  it("treats an all-digit SKU as a UPC candidate", async () => {
    const { barcodeCandidates } = await import("../src/search");
    expect(barcodeCandidates({ barcodes: [], sku: "88883761031" })).toEqual(["088883761031"]);
    expect(barcodeCandidates({ barcodes: [], sku: "843602869685" })).toEqual(["843602869685"]);
    expect(barcodeCandidates({ barcodes: [], sku: "lp-14147" })).toEqual([]);
    expect(barcodeCandidates({ barcodes: [], sku: "2661788" })).toEqual([]);
  });
});
