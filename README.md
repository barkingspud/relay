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

Every response body Relay shows is redacted first: values under token-, secret-, and key-like names, JWTs, bearer strings, and private JWK members. Cookies are never kept.

## Use it

Live: **https://relay.barkingspud.workers.dev** ([record-store sample](https://relay.barkingspud.workers.dev/?sample=1))

- Page: `/` (share a result with `/?domain=example.com`)
- API: `GET /api/inspect?domain=example.com` returns the full report as JSON
- Search: `GET /api/search?q=...` (optional `&stores=a.com,b.com`, up to 12)
- Inspect with the 0.4 fallback: `/api/inspect?domain=example.com&fallback=0.4`
- Sample: `GET /api/sample` inspects the record-store sample in `src/sample.ts` and returns an aggregate tally only. It counts how often each finding appears; it doesn't rank stores.

Results are cached for five minutes so a demo doesn't hit the same store repeatedly.

## Develop

```sh
npm install
npm test          # vitest, offline, against fixtures
npm run typecheck
npm run dev       # wrangler dev, http://localhost:8787
npm run deploy    # wrangler deploy (needs a Cloudflare login)
```

The Worker has no bindings. It has two optional secrets, the consumer key and secret of a Discogs application registered for Relay (`npx wrangler secret put DISCOGS_CONSUMER_KEY` and `npx wrangler secret put DISCOGS_CONSUMER_SECRET`). Use an app registered for Relay alone, not a personal token or another app's keys. Tests use a fake network (`test/helpers.ts`), with fixtures modelled on the spec's own examples and on documents seen in the wild, renamed to `.example` hosts.

## What's next

- Sprint 3: Relay as a personal agent that talks to any Poppy 1.0 Company Agent. It gets an agent identity (client metadata document, JWKS, delegated keys), real Session headers, the conversation protocol, sign-in, and a transcript view. See [docs/sprint-3.md](docs/sprint-3.md).

## Scope and conduct

Relay uses the public spec and public endpoints only. It's an independent project and isn't affiliated with the protocol's authors or any vendor. Findings are published about the spec and how it meets real documents, not as scores for any store or vendor.

## License

[Apache-2.0](LICENSE)
