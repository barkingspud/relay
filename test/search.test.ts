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
  it("reads the last data event of an SSE response", () => {
    const body = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"products":[]}}}\n\n';
    expect(extractResult(parseRpcBody(body, "text/event-stream"))).toMatchObject({ ok: true });
  });

  it("reads catalog JSON from a text content block", () => {
    const json = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"products":[]}' }] } };
    expect(extractResult(json)).toMatchObject({ ok: true, data: { products: [] } });
  });

  it("surfaces JSON-RPC and UCP errors", () => {
    expect(extractResult({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "invalid_profile_url" } })).toMatchObject({ ok: false });
    expect(extractResult({ result: { structuredContent: { ucp: { status: "error" }, messages: [{ content: "nope" }] } } })).toMatchObject({ ok: false, error: "UCP error: nope" });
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
    expect(store.discovery.signedOutOnly).toBe(true);
    // $90 NM is over budget; G+ is below VG+.
    expect(r.listings.map((l) => l.productId)).toEqual(["gid://shop/Product/2", "gid://shop/Product/1"]);
    const orig = r.listings.find((l) => l.productId === "gid://shop/Product/1")!;
    expect(orig.matched).toEqual(["VG+ (wanted VG+ or better)", "original", "US"]);
    expect(orig.barcodes).toEqual(["076732100614"]);
    const reissue = r.listings.find((l) => l.productId === "gid://shop/Product/2")!;
    expect(reissue.missed).toContain("original");
    expect(r.discogs.enabled).toBe(false);
    expect(orig.discogs?.how).toBe("search-link");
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
