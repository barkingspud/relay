# SECURITY.md

## Purpose and authorization

This document defines Runout Relay's security review requirements. All independent reviews are subject to AGENTS.md. Security findings never authorize automatic remediation. This is a review policy, not proof that controls exist or work.

Apply least privilege, defense in depth, secure defaults, explicit authorization, data minimization, fail-secure behavior and separation of trust boundaries.

## Scope and architecture

The initial baseline is Sprint 2: a public TypeScript Cloudflare Worker and browser interface performing signed-out Personal Agent Protocol (Poppy) discovery, OAuth metadata inspection, UCP/MCP catalog search and optional Discogs release matching. Documented surfaces include /, /api/inspect, /api/search, /api/sample and /ucp/profile.json; custom-domain and workers.dev configurations, plus local development. Verify actual routes and methods from source. Do not assume the live deployment matches GitHub.

The application is not currently intended to sign users in, hold user session tokens, perform purchases or mutate merchant state. MCP catalog search may use POST for a read-only operation; assess semantic side effects rather than assuming HTTP method alone establishes safety. Sprint 3 identity, conversations, OAuth and approvals are proposed in docs/sprint-3.md; do not report absent future features as present defects. Review these controls when implemented, or identify design concerns separately as advisories if explicitly in scope.

## Reference standards

Apply relevant OWASP Top 10, API Security Top 10, ASVS, OWASP Top 10 for LLM Applications where applicable, CWE, CVSS and NIST SSDF. Use the applicable Poppy 1.0 and 0.4 versions, UCP and MCP specifications, RFC 9728 (protected resource metadata) and RFC 8414 (authorization server metadata). For future authentication, apply the relevant OAuth security BCP (RFC 9700), PKCE (RFC 7636), PAR (RFC 9126), DPoP (RFC 9449), JWT BCP (RFC 8725) and applicable protocol extensions. Identify exact requirements and version/section evidence before asserting noncompliance. If authoritative specification text or advisories are not available in the approved review environment, report the limitation; do not access external services without authorization or substitute memory for a normative citation.

## Outbound requests and SSRF

Trace every outbound request from user input, store lists, discovery metadata, supported-version documents, OAuth metadata, UCP profiles and MCP endpoints, through normalization, validation, redirect processing and fetch. Include indirect and cached paths.

- Review HTTPS enforcement, URL parsing and canonicalization, host/port restrictions as applicable, userinfo, malformed and ambiguous URLs, IP literals and alternate representations, IPv4/IPv6 private, loopback, link-local, reserved and platform metadata destinations.
- Check DNS resolution and rebinding risks, including what Cloudflare Workers actually guarantees. Distinguish code-level validation from infrastructure assumptions; do not claim private-network reachability without supporting evidence.
- Validate each redirect hop, final destination, redirect limits, origin restrictions, and protocol-specific path/query requirements. Review credential forwarding across redirects and hosts.
- Enforce the documented protocol's same-origin or same-host requirements precisely where applicable; do not invent blanket restrictions that would break legitimate cross-origin issuer or service discovery.
- Review request method and header control, destination-specific credentials, response size limits, parsing limits, timeouts, cancellation, retries, concurrency and total request budgets. Include failure and fallback paths.
- Ensure attacker-controlled metadata cannot induce unauthorized requests, credential disclosure or unintended state changes. Evaluate existing mitigations before reporting defects.

## Protocol correctness and trust

Review Poppy version selection and explicit 0.4 fallback, unsupported versions, advisory versus usable outcomes, required document fields, organization/domain binding, HTTPS and extension validation. Check signed-out usability separately from sign-in readiness; confirm that incompatible or invalid documents cannot silently authorize downstream actions.

Review protected resource/issuer discovery, exact identifier binding, metadata relationships, status/error distinctions and applicable endpoint requirements. Distinguish inspecting advertised OAuth capabilities from implementing an authenticated OAuth client. Assess UCP profile discovery, capability negotiation, MCP endpoint selection, catalog operation restrictions, platform profile headers/metadata, request and response schema validation and error handling. Check that untrusted remote claims do not become trusted assertions or instructions. Preserve provenance and uncertainty in catalog results, pressing matches and Discogs title-based guesses.

## Public API, abuse and resource consumption

Review input limits for domains, queries, store counts and other parameters; request/response schema checks; method restrictions; CORS; rate limiting, abuse prevention and exposure of every public route. Trace fan-out, redirects, retries, discovery, catalog calls and Discogs lookups against the same effective outbound budget where appropriate. Evaluate concurrency, response size, CPU/memory, timeouts, upstream quotas, cache bypass and cost amplification. Check aggregate sample behavior, error disclosure and partial failure handling. Distinguish platform quotas from application abuse controls and document deployment-specific verification needs. Public signed-out access is intentional; do not classify absence of login as a defect without a protected resource or requirement.

## Secrets, redaction and privacy

Review optional DISCOGS_CONSUMER_KEY and DISCOGS_CONSUMER_SECRET and any future credentials as types only. Inspect hardcoded secrets, configuration, available local history within scope, environment handling, frontend bundles, URLs, headers, logs, errors, traces, cached payloads and third-party requests. Verify credential scope, origin binding, transport and redirect behavior. Check redaction of nested and unexpected response structures, tokens, bearer strings, JWTs and private JWK members; do not assume key-name heuristics cover all sensitive data. Redaction must occur before disclosure; assess whether raw sensitive content is retained or cached. Evaluate cookie handling, query/referrer exposure, analytics, retention, unnecessary collection and third-party data sharing. Never reproduce or validate discovered secret values. Report location, type, exposure and owner-led rotation/history assessment using redacted evidence.

## Caching and data integrity

Review cache keys and canonicalization, parameter/version/scope separation, TTL and stale results, error caching, poisoning risks, untrusted response storage, cache size, concurrent misses and cross-request data leakage. Assess whether personalized or authenticated data could be cached in shared storage when those features are introduced. Verify that traces and cached responses accurately identify provenance and do not present guesses as verified facts. Assess rate-limit handling, sorting, currency and price interpretation, pressing/grade matching and incomplete upstream data as appropriate; distinguish correctness problems from security issues.

## Browser security and untrusted content

Trace remote titles, descriptions, URLs, metadata, errors and trace content into every HTML, attribute, script, JSON and DOM rendering context. Review contextual escaping, unsafe DOM sinks, dangerous URL schemes, open redirects, CSP, HTTP security headers, clickjacking, CORS, browser storage and third-party analytics. Assess privacy and credential exposure in rendered traces and shareable links. Review CSRF and cookies when stateful or credentialed behavior exists. Do not equate a CSP with complete injection prevention.

## Future authenticated agent controls — Sprint 3, when implemented

Treat identity, delegation, sessions, OAuth, conversations and approvals as new trust boundaries requiring targeted review before release. Check the following against the actual implementation and versioned protocol:

- Agent identity and client metadata; public-only JWKS, private key isolation, rotation, algorithm restrictions, signature/claim validation and delegated key scope and lifetime.
- Poppy-Session token binding, freshness, replay protection, issuer/audience checks where specified, version handling and pairwise user identifiers; avoid cross-company and cross-visitor linkage.
- OAuth issuer binding, redirect URI validation, state/transaction binding, PKCE, PAR and DPoP where applicable, scope minimization, refresh/revocation, server-side token storage and visitor/company isolation; fail securely on challenge and sign-out.
- Conversation ownership, authorization of each operation, event-stream parsing, resource limits, replay/idempotency where applicable, transcript redaction and cross-user isolation.
- Approval of exact terms: bind the authenticated user, authorized operation and material parameters to the proof; check expiration, replay, retries and changes to terms. Missing or invalid approval must not enable a consequential action. Distinguish user consent from agent identity and permission.
- Direct/indirect prompt injection and untrusted model or remote-agent content where an agent or model interprets it; enforce tool permissions and approval at the execution boundary rather than relying on prompts. Review unauthorized tool use, excessive autonomy, sensitive disclosures and resource consumption.

Do not assume these features are implemented merely because they appear in a design document.

## Supply chain and deployment

Review package manifests and lockfile, dependency provenance and versions, install/build scripts, transitive dependencies, CI permissions if present, and deployment configuration. Do not assert a specific vulnerability without verified version and advisory evidence. Report unavailable advisory data. Review wrangler configuration, Worker routes including workers.dev, environment separation, bindings, secrets, cache behavior, TLS, access controls, logging and monitoring. Inspect available configuration only; do not access Cloudflare production, credentials or external infrastructure. Identify operational checks as pending evidence rather than proven defects.

## Security finding requirements

Use AGENTS.md severity and confidence classifications and stable finding IDs. Include affected component, file/line evidence, root cause, trust boundary, trigger and prerequisites, reachable path, existing mitigations, technical/business impact, CWE/OWASP classification where applicable, smallest effective remediation and proposed regression/verification tests. Use CVSS only if sufficient evidence supports the vector and score. Separate technical severity from release priority.

Verification: Confirmed (direct evidence establishes defect, trigger and consequence); Probable (strong evidence but material condition remains unresolved); Unverified (requires investigation). Static evidence can establish a defect, not successful live exploitation. Label static versus runtime evidence and avoid presenting hypotheses as demonstrated vulnerabilities.

## Testing restrictions and private reporting

Without separate explicit authorization do not run active scanners, exploits, live requests, application code, builds, tests, installs, destructive checks or access production data/credentials; do not modify security controls or repository files. Do not send repository data to external services or publicly disclose vulnerabilities. Review existing fixtures and propose offline regression cases; do not execute them during static review.

Report privately to the owner in the authorized Codex conversation. Preserve detailed reports only in authorized private governance destinations. Never publish findings in Relay's public issues or reports. Prominently identify critical findings without automatically remediating them. Identify unreviewed components, unavailable specifications/advisories, deployment assumptions and runtime checks still needed. Absence of identified vulnerabilities is not proof of security.
