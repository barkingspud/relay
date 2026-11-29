import { describe, expect, it } from "vitest";
import { authServerMetadataUrl, inspect } from "../src/inspect";
import type { Report } from "../src/types";
import { fakeNet, fixture, PLATFORM_ROUTES, SPEC_EXAMPLE_ROUTES } from "./helpers";

const ids = (r: Report) => r.steps.flatMap((s) => s.checks.map((c) => `${c.level}:${c.id}`));
const has = (r: Report, level: string, id: string) => ids(r).includes(`${level}:${id}`);

describe("the spec's own example (3, 3.2)", () => {
  it("is usable by a 1.0 Personal Agent", async () => {
    const r = await inspect("example.com", fakeNet(SPEC_EXAMPLE_ROUTES));
    expect(r.verdict).toBe("usable");
    expect(r.counts.fail).toBe(0);
    expect(r.chosenVersion).toBe("1.0");
    expect(r.signIn).toMatchObject({ issuer: "https://auth.example.com", direct: true, device: true });
    expect(r.channels.map((c) => `${c.kind}:${c.type}`)).toEqual([
      "conversation:poppy",
      "api:openapi",
      "api:mcp",
      "web:website",
      "tasks:tasks",
    ]);
    expect(r.signedOut).toContain("Browse the website, and join the browser to the Session");
  });

  it("only ever sends GETs with no credentials and no Session header", async () => {
    const net = fakeNet(SPEC_EXAMPLE_ROUTES);
    await inspect("https://example.com/some/page", net);
    expect(net.calls.length).toBe(3);
    for (const { init } of net.calls) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("manual");
      const headers = new Headers(init.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("poppy-session")).toBe(false);
      expect(headers.has("cookie")).toBe(false);
    }
  });
});

describe("a platform document still on 0.4 (3.4)", () => {
  it("must not be used by a 1.0 Personal Agent, and the rest is advisory", async () => {
    const r = await inspect("www.records.example", fakeNet(PLATFORM_ROUTES));
    expect(r.verdict).toBe("not-usable");
    expect(r.declaredVersion).toBe("0.4");
    expect(r.chosenVersion).toBeNull();
    expect(has(r, "fail", "version.incompatible")).toBe(true);
    // Only the version gate fails outright; everything after it is downgraded.
    expect(r.counts.fail).toBe(1);
    expect(r.steps.slice(2).every((s) => s.advisory)).toBe(true);
    expect(has(r, "warn", "agent.description")).toBe(true); // 1.0 breaking change
    expect(has(r, "warn", "ucp.pkjwt")).toBe(true); // UCP 4, advisory here
  });

  it("still traces the issuer link and the UCP profile", async () => {
    const r = await inspect("www.records.example", fakeNet(PLATFORM_ROUTES));
    expect(has(r, "pass", "issuer.found")).toBe(true);
    expect(has(r, "pass", "as.pr.ok")).toBe(true);
    expect(has(r, "pass", "ucp.ask.ok")).toBe(true);
    expect(r.signIn).toMatchObject({ direct: true, device: false, dpop: true });
    expect(r.signedOut).toContain("Search the catalog (UCP)");
  });

  it("redacts token-shaped values in what it shows", async () => {
    // A merchant ID under a payment handler is public configuration and stays visible; a credential
    // in the same object is redacted.
    const ucp = JSON.parse(fixture("platform.ucp.json"));
    const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJNQVJLRVJKV1QifQ.c2lnbmF0dXJlTUFSS0VSSldUc2lnbmF0dXJl";
    ucp.ucp.payment_handlers["com.example.pay"][0].config.merchant_info.auth_jwt = jwt;
    const r = await inspect("www.records.example", fakeNet({ ...PLATFORM_ROUTES, "https://www.records.example/.well-known/ucp": JSON.stringify(ucp) }));
    const ucpBody = r.steps.find((s) => s.title === "Read the UCP profile")!.exchanges[0]!.body!;
    expect(ucpBody).toContain("10000000000000000001");
    expect(ucpBody).not.toContain(jwt);
    expect(ucpBody).not.toContain("eyJzdWIiOiJNQVJLRVJKV1QifQ");
    expect(ucpBody).toContain("[redacted]");
    const asBody = r.steps.find((s) => s.title === "Check the issuer's metadata")!.exchanges[0]!.body!;
    expect(asBody).toContain("oauth/token"); // endpoints stay visible
  });
});

describe("version selection", () => {
  it("uses a compatible document from supported_versions on the same host", async () => {
    const legacy = { ...JSON.parse(fixture("spec-example-1.0.poppy.json")), protocol_version: "0.4", supported_versions: { "1.0": "https://example.com/poppy/1.0.json" } };
    const net = fakeNet({
      ...SPEC_EXAMPLE_ROUTES,
      "https://example.com/.well-known/poppy.json": JSON.stringify(legacy),
      "https://example.com/poppy/1.0.json": fixture("spec-example-1.0.poppy.json"),
    });
    const r = await inspect("example.com", net);
    expect(r.chosenVersion).toBe("1.0");
    expect(r.verdict).toBe("usable");
  });

  it("ignores a supported_versions URL on another host", async () => {
    const legacy = { ...JSON.parse(fixture("spec-example-1.0.poppy.json")), protocol_version: "0.4", supported_versions: { "1.0": "https://evil.example/1.0.json" } };
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/poppy.json": JSON.stringify(legacy) }));
    expect(r.verdict).toBe("not-usable");
    expect(has(r, "warn", "sv.host")).toBe(true);
  });

  it("treats 1.1 as compatible with 1.0", async () => {
    const doc = { ...JSON.parse(fixture("spec-example-1.0.poppy.json")), protocol_version: "1.1" };
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/poppy.json": JSON.stringify(doc) }));
    expect(r.chosenVersion).toBe("1.1");
    expect(r.verdict).toBe("usable");
  });
});

describe("fetching (3)", () => {
  it("follows an HTTPS redirect and checks organization.domain against the final host", async () => {
    const net = fakeNet({
      ...SPEC_EXAMPLE_ROUTES,
      "https://www.example.com/.well-known/poppy.json": { status: 301, headers: { location: "https://example.com/.well-known/poppy.json" } },
    });
    const r = await inspect("www.example.com", net);
    expect(r.verdict).toBe("usable");
    expect(has(r, "pass", "org.domain.match")).toBe(true);
  });

  it("refuses a redirect off the well-known path", async () => {
    const net = fakeNet({
      "https://example.com/.well-known/poppy.json": { status: 302, headers: { location: "/uploads/poppy.json" } },
      "https://example.com/uploads/poppy.json": fixture("spec-example-1.0.poppy.json"),
    });
    const r = await inspect("example.com", net);
    expect(r.verdict).toBe("not-usable");
    expect(has(r, "fail", "fetch.finalpath")).toBe(true);
  });

  it("refuses a redirect to http", async () => {
    const net = fakeNet({ "https://example.com/.well-known/poppy.json": { status: 301, headers: { location: "http://example.com/.well-known/poppy.json" } } });
    const r = await inspect("example.com", net);
    expect(has(r, "fail", "fetch.redirect.https")).toBe(true);
    expect(net.calls.length).toBe(1);
  });

  it("refuses a redirect to a private name", async () => {
    const net = fakeNet({ "https://example.com/.well-known/poppy.json": { status: 301, headers: { location: "https://localhost/.well-known/poppy.json" } } });
    const r = await inspect("example.com", net);
    expect(has(r, "fail", "fetch.redirect.address")).toBe(true);
    expect(net.calls.length).toBe(1);
  });

  it("flags a document copied from another domain", async () => {
    const net = fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://copy.example/.well-known/poppy.json": fixture("spec-example-1.0.poppy.json") });
    const r = await inspect("copy.example", net);
    expect(has(r, "fail", "org.domain.mismatch")).toBe(true);
    expect(r.verdict).toBe("not-usable");
  });

  it("reports a missing document as not-found", async () => {
    const r = await inspect("nothing.example", fakeNet({}));
    expect(r.verdict).toBe("not-found");
  });

  it("rejects IP literals and local names before fetching", async () => {
    for (const input of ["127.0.0.1", "http://example.com", "intranet", "printer.local", "example.com:8443"]) {
      const net = fakeNet({});
      const r = await inspect(input, net);
      expect(r.verdict, input).toBe("error");
      expect(net.calls.length, input).toBe(0);
    }
  });
});

describe("issuer discovery (3.2)", () => {
  it("fails when the issuer doesn't list the domain in protected_resources", async () => {
    const as = { ...JSON.parse(fixture("spec-example.as.json")), protected_resources: ["https://other.example"] };
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://auth.example.com/.well-known/oauth-authorization-server": JSON.stringify(as) }));
    expect(has(r, "fail", "as.pr")).toBe(true);
    expect(r.signIn?.issuer).toBeNull();
  });

  it("fails when the metadata's issuer differs by a character", async () => {
    const as = { ...JSON.parse(fixture("spec-example.as.json")), issuer: "https://auth.example.com/" };
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://auth.example.com/.well-known/oauth-authorization-server": JSON.stringify(as) }));
    expect(has(r, "fail", "as.issuer")).toBe(true);
  });

  it("needs auth.issuer when several authorization servers are listed", async () => {
    const prm = { ...JSON.parse(fixture("spec-example.prm.json")), authorization_servers: ["https://auth.example.com", "https://staff.example.com"] };
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/oauth-protected-resource": JSON.stringify(prm) }));
    expect(has(r, "fail", "issuer.ambiguous")).toBe(true);
  });

  it("does not treat a server error as 'no issuer'", async () => {
    const r = await inspect("example.com", fakeNet({ ...SPEC_EXAMPLE_ROUTES, "https://example.com/.well-known/oauth-protected-resource": { status: 503, body: "busy" } }));
    expect(has(r, "fail", "issuer.invalid")).toBe(true);
  });

  it("accepts a signed-out Company with no issuer", async () => {
    const doc = JSON.parse(fixture("spec-example-1.0.poppy.json"));
    delete doc.auth;
    const r = await inspect("example.com", fakeNet({ "https://example.com/.well-known/poppy.json": JSON.stringify(doc) }));
    expect(has(r, "info", "issuer.none")).toBe(true);
    expect(r.verdict).toBe("usable");
  });

  it("builds the RFC 8414 metadata URL for issuers with a path", () => {
    expect(authServerMetadataUrl("https://auth.example.com")).toBe("https://auth.example.com/.well-known/oauth-authorization-server");
    expect(authServerMetadataUrl("https://p.example/tenant/7")).toBe("https://p.example/.well-known/oauth-authorization-server/tenant/7");
  });
});

describe("sample summary", () => {
  it("keeps store names out of example messages", async () => {
    const { summarize } = await import("../src/sample");
    const r = await inspect("www.records.example", fakeNet(PLATFORM_ROUTES));
    const s = summarize([r]);
    const text = JSON.stringify(s.findings);
    expect(text).not.toMatch(/records/i);
    expect(s.findings.find((f) => f.id === "ucp.hosts")!.example).toContain("on …. They");
    expect(s.findings.find((f) => f.id === "ucp.hosts")).toBeTruthy();
  });
});

describe("0.4 fallback (3.4 with two implemented versions)", () => {
  it("uses a 0.4 document, reports 1.0 gaps, and stays usable signed out", async () => {
    const r = await inspect("www.records.example", fakeNet(PLATFORM_ROUTES), new Date(), { fallback04: true });
    expect(r.fallback).toBe(true);
    expect(r.chosenVersion).toBe("0.4");
    expect(r.verdict).toBe("usable");
    expect(r.signedOutOnly).toBe(true);
    expect(has(r, "warn", "version.fallback")).toBe(true);
    expect(has(r, "info", "agent.description")).toBe(true);
    expect(has(r, "fail", "ucp.pkjwt")).toBe(true); // also a MUST in 0.4's UCP extension
    expect(r.ucp?.mcpEndpoint).toBe("https://records.platform.example/api/ucp/mcp");
  });

  it("is off by default", async () => {
    const r = await inspect("www.records.example", fakeNet(PLATFORM_ROUTES));
    expect(r.fallback).toBe(false);
    expect(r.verdict).toBe("not-usable");
  });
});
