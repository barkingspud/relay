# Runout Relay

**What does a personal agent see at your front door?**

Relay is an open-source probe and inspector for the [Personal Agent Protocol (Poppy) 1.0](https://personalagentprotocol.org/docs/1.0/spec), built from the personal-agent side. Give it a domain and it does what a Poppy 1.0 Personal Agent does before its first request: fetch `/.well-known/poppy.json`, choose a protocol version, check the document, find and verify the OAuth issuer, and read any linked profile. It shows every step as a trace, with the spec section behind each check.

Sprint 1 is discovery only. Relay is signed out and read only: it sends plain `GET` requests to public discovery URLs, with no Session header, token, or cookie, and it never calls an endpoint that acts on anything.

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

The Worker has no bindings and no secrets. Tests use a fake network (`test/helpers.ts`), with fixtures modelled on the spec's own examples and on documents seen in the wild, renamed to `.example` hosts.

## What's next

- Sprint 2: a Personal Agent identity (client metadata document, JWKS, delegated keys) so Relay can send a real Session header and read the `tasks` endpoint and signed-out APIs.
- Later: signed-in flows against a test fixture, and approval experiments.

## Scope and conduct

Relay uses the public spec and public endpoints only. It's an independent project and isn't affiliated with the protocol's authors or any vendor. Findings are published about the spec and how it meets real documents, not as scores for any store or vendor.

## License

[Apache-2.0](LICENSE)
