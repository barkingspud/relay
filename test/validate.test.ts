import { describe, expect, it } from "vitest";
import { redactText } from "../src/redact";
import { validateDocument } from "../src/validate";
import { fixture } from "./helpers";

const base = () => JSON.parse(fixture("spec-example-1.0.poppy.json"));
const failIds = (doc: Record<string, unknown>, host = "example.com") =>
  validateDocument(doc, host).checks.filter((c) => c.level === "fail").map((c) => c.id);

describe("poppy.json fields (3.1)", () => {
  it("passes the spec's example", () => {
    expect(failIds(base())).toEqual([]);
  });

  it("requires a description on every conversation entry (8.1, breaking in 1.0)", () => {
    const doc = base();
    delete doc.agent.protocols[0].description;
    expect(failIds(doc)).toContain("agent.description");
  });

  it("requires at least one channel", () => {
    const doc = base();
    delete doc.agent;
    delete doc.apis;
    delete doc.web;
    expect(failIds(doc)).toContain("channels.none");
  });

  it("requires both fields in each scope hint (4.7)", () => {
    const doc = base();
    doc.auth.scope_hints["orders:read"] = { changes: "none" };
    expect(failIds(doc)).toContain("auth.hints.fields");
  });

  it("flags http:// anywhere, once", () => {
    const doc = base();
    doc.apis[0].url = "http://api.example.com/openapi.json";
    doc.organization.extra = { link: "http://example.com" };
    const ids = failIds(doc);
    expect(ids.filter((i) => i === "apis.url")).toHaveLength(1);
    expect(ids.filter((i) => i === "https.everywhere")).toHaveLength(1);
  });

  it("warns on an unknown plain extension name (3.3)", () => {
    const doc = { ...base(), extensions: { "gift-wrap": [{ version: "1" }], "example.com/gift-wrap": [{ version: "2" }] } };
    const checks = validateDocument(doc, "example.com").checks;
    expect(checks.find((c) => c.id === "ext.reserved")?.message).toContain("gift-wrap");
    expect(checks.filter((c) => c.id === "ext.reserved")).toHaveLength(1);
  });

  it("requires the ucp extension for a ucp conversation entry (UCP 5)", () => {
    const doc = base();
    doc.agent.protocols.push({ type: "ucp", endpoint: "https://example.com/.well-known/ucp", description: "Product questions" });
    expect(failIds(doc)).toContain("agent.ucp.ext");
  });

  it("compares organization.domain ignoring case", () => {
    const doc = base();
    doc.organization.domain = "Example.COM";
    expect(failIds(doc)).toEqual([]);
  });
});

describe("redaction", () => {
  it("hides tokens and token-shaped strings but keeps endpoints", () => {
    const out = redactText(
      JSON.stringify({
        access_token: "abc123",
        token_endpoint: "https://auth.example.com/oauth/token",
        note: "Bearer abcdefghijklmnopqrstu and eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig",
        keys: [{ kty: "EC", d: "private-part", x: "public-part" }],
      }),
    );
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("abcdefghijklmnopqrstu");
    expect(out).not.toContain("eyJhbGciOiJFUzI1NiJ9");
    expect(out).not.toContain("private-part");
    expect(out).toContain("public-part");
    expect(out).toContain("https://auth.example.com/oauth/token");
  });
});
