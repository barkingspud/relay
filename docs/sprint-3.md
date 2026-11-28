# Sprint 3 proposal: a personal agent that talks to any Poppy 1.0 Company Agent

**Goal.** Point Relay at any company that publishes a Poppy 1.0 `poppy.json` with a `poppy` conversation entry. Relay discovers it, opens a conversation as a real Personal Agent, and shows the whole exchange as a transcript you can run live in a demo: what the person asked, what each side's agent said, every request, every sign-in, and every approval.

Relay stays vendor-neutral. It speaks the public spec to whatever endpoint the user enters. The repo contains no company-specific code or configuration.

## Slices

Each slice can be demoed on its own.

### 3a. Identity and a signed-out conversation
- **Agent identity (4.1).** Relay publishes a client metadata document at `/agent.json`, which is its `client_id`. It also publishes `/jwks.json` with public keys only. The private key is a Worker secret.
- **Session header (5.2).** For each request, Relay signs a fresh `Poppy-Session` JWT. It uses a short-lived delegated ES256 key, which the long-term key vouches for in `poppy_dlg`. Every request also carries `Poppy-Version`.
- **User IDs (5.1).** Each browser visitor gets a random User ID per Company. It is pairwise, opaque, and never derived from personal data.
- **Conversations (8.2–8.6, 8.12–8.13).** Relay can start a conversation, send messages, read and stream events, hand off to a person, close, and handle the errors (`invalid_session`, `version_unsupported`, `conversation_not_found`, rate limits).
- **Transcript view.** A split screen shows the conversation on one side and the protocol trace on the other. Tokens are redacted, and there's a "presenter mode" for demos.
- **Test fixture.** A small spec-following conversation endpoint for tests only. It isn't deployed or published as a "company agent".

### 3b. Signing in
- **Direct Sign-In (4.2).** Authorization code with PKCE, `prompt=consent`, `iss` checking, and PAR when the Company requires it. Relay requests scopes from `auth.scopes` and shows the scope hints to the person before sign-in.
- **Tokens.** DPoP-bound access tokens when the issuer supports them (4.5), plus refresh and revocation (4.4, 4.6). Refresh tokens are stored server-side, per visitor, in Workers KV or D1.
- **Mid-conversation sign-in (8.11).** Relay handles `401` and `insufficient_scope` challenges, and sign-out ends the session (5.5).

### 3c. Approvals
- **Operations extension (v3).** When the Company Agent needs approval for exact terms, Relay shows them to the person, signs the approval, and retries at most once. The transcript shows what was approved and the proof.
- This is also where the passkey-signed approvals idea fits, later, as a proposed extension.

## What you'd need on the company side for a work demo

These are generic Poppy 1.0 requirements. How a given vendor exposes them is in that vendor's docs, so check each one in your demo tenant.

1. **A domain that serves `/.well-known/poppy.json`** declaring `protocol_version` `1.0`, with an `agent.protocols` entry of `type: "poppy"`, an HTTPS `endpoint`, and a `description`. `organization.domain` must be that same host. If the vendor hosts the endpoint, the document still has to be served from a domain the demo controls (spec 3).
2. **Signed-out first.** For 3a, the conversation endpoint only needs to accept Relay's Session header. If the endpoint verifies Session headers, it has to accept Relay's `client_id`, `https://relay.barkingspud.workers.dev/agent.json`, and fetch its JWKS from there.
3. **For sign-in (3b), an OAuth issuer** that:
   - publishes RFC 8414 metadata whose `protected_resources` lists the demo domain;
   - is named in `/.well-known/oauth-protected-resource` on that domain;
   - accepts a URL `client_id` (Client ID Metadata Document) and `private_key_jwt` client assertions (ES256 or PS384), with Relay's redirect URI `https://relay.barkingspud.workers.dev/oauth/callback`;
   - supports PKCE and refresh tokens, and optionally DPoP and PAR;
   - has at least one described scope that the Company Agent enforces;
   - has a demo test user account.
4. **For approvals (3c),** the Operations extension enabled on the Company side, if the vendor supports it.

Relay's inspector tab checks items 1 and 3 before you go live. Run it against the demo domain first.

## Not in Sprint 3
- Any vendor-specific integration or configuration in the repo.
- Using the person's own accounts at real stores.
- Agent-to-agent negotiation beyond what the spec defines.
