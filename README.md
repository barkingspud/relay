# Runout Relay

**What does a personal agent see at your front door?** And can it find you a record there?

Relay is an open-source probe and inspector for the [Personal Agent Protocol (Poppy) 1.0](https://personalagentprotocol.org/docs/1.0/spec), built from the personal-agent side. Give it a domain and it does what a Poppy 1.0 Personal Agent does before its first request: fetch `/.well-known/poppy.json`, choose a protocol version, check the document, find and verify the OAuth issuer, and read any linked profile. It shows every step as a trace, with the spec section behind each check.

Relay is signed out. Discovery is plain `GET` requests to public discovery URLs. Search (Sprint 2) adds one read-only call per store, UCP catalog search. Relay sends no Session header, token, or cookie, and it never calls an endpoint that changes anything.

## Find a pressing (Sprint 2)

Type what you want, such as `Aja, original US, VG+, under $40`. For each store in the sample, Relay:

1. Discovers the store through Poppy with the **0.4 fallback** on. Relay implements 1.0 and 0.4, and spec 3.4 has an agent choose the newest version it implements. The documents live today declare 0.4, so the trace says when the fallback was used. Rules that are new in 1.0 are reported as gaps, not failures.
2. Reads the store's UCP profile from discovery and calls `search_catalog` on its `dev.ucp.shopping` MCP endpoint. The query goes as text, and the price goes as a filter. The call names Relay's UCP platform profile (`/ucp/profile.json`) in `meta["ucp-agent"]` and the `UCP-Agent` header. This is UCP used on its own, which the Poppy `ucp` extension allows; Relay doesn't send the Poppy Session header yet.
3. Checks grade and pressing hints (`original`, `US`, `mono`, …) against each listing's text. Listings below the grade you asked for are dropped. Hints show as matched or missed and never filter.
4. Matches listings to Discogs releases, by barcode first and then title, when Relay's own Discogs app key and secret are set. A title match is labelled as a best guess. Without them, each listing links to a Discogs search.

Results are listed cheapest first. The per-store trace is in alphabetical order and shows every request and response.

## What it checks

| Step | What a Personal Agent does | Spec |
|---|---|---|
| Fetch | GET `https://{domain}/.well-known/poppy.json`. Follow redirects by hand: each must be HTTPS, must not point at a local or private name, and the final URL must be exactly the well-known path with no query. | [3](https://personalagentprotocol.org/docs/1.0/spec#discovery) |
| Version | Pick the newest version, from `protocol_version` and `supported_versions`, that is compatible with 1.0 (same major; before 1.0, same minor too). Load a `supported_versions` document only from the same host, without redirects. If none is compatible, the Personal Agent must not use the document. Relay then marks the rest of the trace as **advisory**: what the document would need under 1.0. | [3.4](https://personalagentprotocol.org/docs/1.0/spec#versions) |
| Fields | `organization` (and `domain` equal to the serving host), at least one of `agent`/`apis`/`web`, a `description` on every conversation entry, scope descriptions and hints, extension names and versions, `supported_versions` hosts, and HTTPS on every URL. | [3.1](https://personalagentprotocol.org/docs/1.0/spec#fields), [3.3](https://personalagentprotocol.org/docs/1.0/spec#extensions), [4.7](https://personalagentprotocol.org/docs/1.0/spec#scopes), [8.1](https://personalagentprotocol.org/docs/1.0/spec#conversation-protocols) |
| Issuer | Read `/.well-known/oauth-protected-resource` (RFC 9728): `resource` must be exactly `https://{domain}`, and `authorization_servers` plus `auth.issuer` select the issuer. A 404 means no issuer; any other error is not treated as "no issuer". | [3.2](https://personalagentprotocol.org/docs/1.0/spec#oauth-server) |
| Issuer metadata | Read RFC 8414 metadata: `issuer` must match character for character and `protected_resources` must list the domain. Then the required endpoints and grants, which sign-in types are offered, PAR, and DPoP. | [3.2](https://personalagentprotocol.org/docs/1.0/spec#oauth-server), [4](https://personalagentprotocol.org/docs/1.0/spec#oauth) |
| UCP profile | If the Company lists the `ucp` extension, read `/.well-known/ucp` on the same host (no redirects), list its services and capabilities, and check the `ucp` conversation entry and the sign-in rules the extension adds. | [UCP extension](https://personalagentprotocol.org/docs/1.0/extensions/ucp) |

The result is one of: **usable** by a 1.0 Personal Agent, **not usable**, **not found**, or **error**. Alongside it, Relay lists the channels the Company advertises, its sign-in options, and what an agent could do without signing the User in.

Every response body Relay shows is redacted first: values of any type under token-, secret-, and key-like names (including inside arrays and JSON embedded in text), JWTs, bearer strings, prefixed API keys, and private or symmetric JWK members inside key-shaped objects (EC, OKP, symmetric, and RSA, even when the key is malformed). Public protocol metadata stays readable: OAuth endpoints and supported methods, public JWK members, a UCP message's or error's `code`, a payment handler's `merchant_id`, and a detached JWS `signature` (one with a `protected` header and no `payload`) are shown in those contexts only; the same names elsewhere stay hidden. URLs in traces lose userinfo, fragments, and sensitive query values, and a UCP service `endpoint` is shown the same way as the structured endpoint field. Upstream error text isn't passed through; Relay writes its own messages. In catalog traces, JSON-RPC error messages and data, tool error content, UCP message content, and fields Relay doesn't know are left out (unknown fields are named, not shown); codes, `isError`, and the UCP status stay visible. JSON embedded in a string, including MCP text content in catalog traces, is shown compact and capped at 2,000 characters plus a fixed 26-character " … (the rest is not shown)" suffix; one longer than 16,384 characters, nested too deeply (counting the levels around it), or not valid JSON is replaced by a fixed marker and never shown raw. OAuth `authorization_code` and `code_verifier` values are hidden, and a key object embedded in a string is treated like the same object written natively. Field names that carry a recognizable credential or URL userinfo are left out (with a count), and URL path segments that carry one, as written or percent-decoded, are shown as `[redacted]`; routing always uses the original URL. Catalog traces show only the pagination fields `limit`, `offset`, `page`, `page_size`, `total`, `total_count` and `count` (numbers) and `has_more`, `has_next_page` and `has_previous_page` (booleans). Product ids, variant ids, SKUs, and links that carry a recognizable credential are left out of listings. Response headers are kept only in the forms Relay expects. Cookies are never kept. Redaction is pattern- and name-based, so it can't promise to recognize every secret.

## Use it

Live: **https://relay.runoutlabs.ai** ([record-store sample](https://relay.runoutlabs.ai/?sample=1))

- Page: `/` (share a result with `/?domain=example.com`)
- API: `GET /api/inspect?domain=example.com` returns the full report as JSON
- Search: `GET /api/search?q=...` (optional `&stores=a.com,b.com`, up to 12)
- Inspect with the 0.4 fallback: `/api/inspect?domain=example.com&fallback=0.4`
- Sample: `GET /api/sample` inspects the record-store sample in `src/sample.ts` and returns an aggregate tally only. It counts how often each finding appears; it doesn't rank stores.

Complete results are cached for five minutes so a demo doesn't hit the same store repeatedly. An incomplete result is sent with `Cache-Control: no-store` and never cached, and responses say `x-relay-cache: hit` or `miss`. A cached response is served only after its status, headers, size (4 MiB) and body shape are checked; it is rebuilt with Relay's own headers, and anything else is treated as a miss. A search whose query carries a recognizable credential is answered with the credential redacted, but never cached. Relay also keeps routing records for an hour and Discogs answers for a day; on every read, each entry is rebuilt field by field and checked, and one that doesn't pass is ignored. Catalog endpoints are kept in the shared routing cache only when they are in canonical form and have no credentials, query, or fragment and a short, plain path; any other endpoint is used, in its canonical form, for that request only. The three caches use versioned namespaces, and entries written under earlier namespaces are never read. Cache keys use only the effective inputs (normalized domain, fallback flag, query, and the normalized, de-duplicated store list), so extra query parameters don't bypass the cache. `HEAD` is refused with `405` on the three API routes above, since answering it would mean doing the work.

API responses note:

- `report.input` is the normalized domain, and empty when the input was rejected. Rejected input is never echoed.
- Inspect, search and sample responses carry `coverage`: whether all planned work finished within the request's limits, which limit stopped it (`budget` or `deadline`), how many operations were used, and how many optional cache operations were skipped. The counters are taken after the response's own cache write is reserved or skipped; a cached response carries the counters of the run that produced it. Complete means the planned work was done, not that every upstream answered: a store whose own request timed out or failed (including its UCP profile or an alternate version document) is reported as that store's `error`, not as a limit, and isn't kept in the routing cache. A direct inspection whose discovery document timed out is answered as a transient `error` with its trace, sent `no-store`, and not cached. A skipped optional cache operation doesn't make a response incomplete. A store whose catalog was larger than Relay reads is reported with `capped`, and the response can still be complete. A store cut short by a limit has `status: "incomplete"`. Search also reports `rejectedStores`, the number of `stores` entries that weren't valid domains, `enrichmentIncomplete`, and `discogs.complete`, which is false when a Discogs lookup was skipped or cut short to stay within the limits (including by the deadline during the pause between lookups). A result that arrives after the deadline is treated as late, even if a timer fired late.
- Each trace exchange may carry `outcome` (`destination`, `budget`, `deadline`, `timeout`, `too-large`, `bad-body`, `network` or `cancelled`) when it failed. Bodies that aren't JSON, or are nested too deeply, are summarized rather than shown, and formatted bodies are cut at a fixed size.

## Limits and outbound requests

Every outbound request goes through one wrapper (`Invocation.fetcher` in `src/limits.ts`), which applies, in order:

1. **Destination policy** (`checkDestination` in `src/net.ts`): HTTPS, default port, no userinfo, a domain name rather than an IP literal in any form the URL parser accepts, and no local or internal names. A refused destination is never contacted. This checks names only; Relay can't see what a name resolves to.
2. **Budget**: at most 46 outbound operations per request, counting fetch attempts and Cache API reads and writes. Each one is reserved before it starts.
3. **Deadline**: 20 seconds for the request's outbound work. Each request also has its own timeout (8s for discovery, 10s for catalog and Discogs).

Stores, and sample domains, are worked on four at a time. Response bodies are read as a stream with byte caps (512 KiB for discovery documents, 2 MiB for a catalog search, 256 KiB for Discogs), and parsed JSON may be nested at most 64 levels. From one catalog response Relay processes at most 50 products and 100 variants per product.

| Request | Where | Notes |
|---|---|---|
| `poppy.json` and each redirect hop | `src/inspect.ts` | Redirects followed by hand, at most 5, each checked by the destination policy |
| `supported_versions` document | `src/inspect.ts` | Same host only, no redirects |
| Protected resource and issuer metadata | `src/inspect.ts` | Inspector and sample only; search skips them |
| UCP profile | `src/inspect.ts` | Same host, no redirects |
| Catalog search (MCP `POST`) | `src/search.ts` | Endpoint from the UCP profile, checked when chosen and again on every use, including from cache; redirects not followed |
| Discogs search | `src/search.ts` | Only to `https://api.discogs.com`, the one destination that receives Relay's Discogs credentials; redirects never followed |
| Cache reads and writes | `src/index.ts`, `src/search.ts` | Counted in the budget; only complete, sanitized results are written |

## Develop

Node `^22.12.0 || ^24.0.0 || >=26.0.0` (22.12.0 at minimum). That's the range the locked Wrangler, Miniflare, and Vitest versions support together.

```sh
npm install
npm test          # vitest, offline, against fixtures
npm run typecheck
npm run dev       # wrangler dev, http://localhost:8787
npm run deploy    # wrangler deploy (needs a Cloudflare login)
```

### Deployment

- **Hostname.** Relay is served at `relay.runoutlabs.ai` only. `wrangler.toml` sets `workers_dev = false` and `preview_urls = false`, so a deploy doesn't re-enable the workers.dev URL or per-version preview URLs.
- **Access.** The goal is anonymous public access: no one needs to sign in to use Relay. While a new deployment is being checked, the hostname may sit temporarily behind Cloudflare Access. That is an operational step, not part of the application, and it is removed when the deployment is made public.
- **Discogs.** Relay is deployed and checked first without the optional Discogs credentials. Without them, listings link to a Discogs search instead of a matched release.
- **Observability.** Requests carry user-supplied domains and search queries, so the settings are conservative:
  - query strings are removed from logged URLs;
  - automatic per-request invocation logs are off;
  - logs aren't persisted;
  - tracing is off.

  Relay writes no logs of its own, so what is left is live viewing of uncaught errors, plus Cloudflare's standard request metrics. The result is limited monitoring: there is no stored request history to search afterwards. Sampling is 100%.
- **Authorization.** Deploying, and opening the hostname to the public, are each separate steps that need the owner's authorization.

The Worker has no bindings. It has two optional secrets, the consumer key and secret of a Discogs application registered for Relay (`npx wrangler secret put DISCOGS_CONSUMER_KEY` and `npx wrangler secret put DISCOGS_CONSUMER_SECRET`). Use an app registered for Relay alone, not a personal token or another app's keys. Tests use a fake network (`test/helpers.ts`), with fixtures modelled on the spec's own examples and on documents seen in the wild, renamed to `.example` hosts.

## What's next

- Sprint 3: Relay as a personal agent that talks to any Poppy 1.0 Company Agent. It gets an agent identity (client metadata document, JWKS, delegated keys), real Session headers, the conversation protocol, sign-in, and a transcript view. See [docs/sprint-3.md](docs/sprint-3.md).

## Scope and conduct

Relay uses the public spec and public endpoints only. It's an independent project and isn't affiliated with the protocol's authors or any vendor. Findings are published about the spec and how it meets real documents, not as scores for any store or vendor.

## License

[Apache-2.0](LICENSE)
