# Field Note 1: What a personal agent sees at a record store's front door

*Draft, 28 Nov 2026. Runout Labs Field Notes.*

The Personal Agent Protocol (Poppy) 1.0 shipped on November 14. It covers how an agent acting for one person finds a company, signs that person in, and talks to the company's systems. Most of the early writing is from the company side, so I wanted to look from the other side: what does a personal agent actually see when it shows up?

I built a small open-source inspector called Relay to find out. You give it a domain. It does exactly what the spec tells a 1.0 personal agent to do before its first request, and shows each step. Then I pointed it at the places I'd send an agent for records: nine independent record stores and labels whose shops run on Shopify.

## 1. The front door is already there

Eight of the nine publish a `poppy.json` at `/.well-known/poppy.json`. None of these stores did anything to get one. The platform publishes it for them.

That's the real adoption story for a protocol like this. It won't spread one integration at a time. It spreads when the platforms and the company-side vendors ship it, and every business on them gets a front door overnight. The ninth store simply didn't have one, which is a useful reminder that "on the platform" doesn't mean "on the protocol."

## 2. Every door says 0.4, and a strict 1.0 agent has to walk past

All eight documents declare `"protocol_version": "0.4"`.

Section 3.4 of the 1.0 spec is precise about what that means. Two versions are compatible when they share a major version, and before 1.0 they also need the same minor version. 0.4 and 1.0 don't match, so a personal agent that implements only 1.0 must not use any of these documents. In Relay's terms, 0 of 8 are usable by a strict 1.0 agent today.

I don't read that as a problem with the stores or the platform. Two weeks is not long, and the rule is doing what it should: 0.x was explicitly a draft series, and 1.0 includes breaking changes. But it has a practical consequence for anyone building the personal-agent side right now. You either speak 0.4 and 1.0 for a while, or you see an empty internet.

The spec already has the way through. `supported_versions` lets a company serve its preferred document at the well-known URL and list other versions at URLs on the same host. A platform can move to 1.0 and keep 0.4 working, and an agent picks the newest one it can use. Relay follows that path when it's there.

## 3. What would 1.0 need from these documents?

Relay keeps going after the version gate and marks the rest of the trace as advisory: what each document would need if it said 1.0.

Two things would change, and both are small. 1.0 requires a `description` on every entry in `agent.protocols`, so an agent can tell what the agent behind each endpoint helps with before it picks one. 0.4 didn't ask for it, so the documents don't have it. The other isn't new in 1.0: the UCP extension, in 0.4 as in 1.0, asks a company that offers both Poppy sign-in and UCP account linking to advertise `private_key_jwt` on its sign-in server, because that's how a personal agent proves who it is. It only matters for signing in through Poppy. Signed-out shopping works without it.

The rest of discovery holds up well. My favourite part of the spec is the two-sided issuer check. The store's domain names its OAuth issuer, and the issuer's own metadata lists the store's domain back. Copy a `poppy.json` to another domain and it stops speaking for anyone. All eight passed that check in both directions.

## 4. What an agent could do signed out

All eight point to a Universal Commerce Protocol (UCP) profile through Poppy's `ucp` extension. That profile tells an agent what it can do without the person signing in: search the catalog, look up products, build a cart, prepare a guest checkout for the buyer to finish, and ask the store questions.

That's most of what a crate digger's agent needs. "Find a first pressing of this record across the stores I like" is a signed-out task. Sign-in only comes in for things like order history or saved addresses, and all eight mark that scope as irreversible and touching personal data, so the agent knows to ask first.

## 5. What's next

Next sprint, Relay gets its own identity as a personal agent: a client metadata document, signing keys, and real Session headers. That lets it go past the front door to the endpoints that need a Session, such as the tasks endpoint, where a company says what it doesn't offer through the protocol.

Relay is Apache-2.0 at [github.com/barkingspud/relay](https://github.com/barkingspud/relay), and the live inspector is at [relay.barkingspud.workers.dev](https://relay.barkingspud.workers.dev). It uses only the public spec and public endpoints. Try it on your own domain.

*Disclosure: I lead sales engineering at NiCE Cognigy. Relay is a personal Runout Labs project built only on the public spec and public endpoints.*

---

**Method.** Nine domains chosen by hand on 28 Nov 2026 (list in `src/sample.ts`). Each was inspected with Relay, running on Cloudflare, against the pinned 1.0 spec. The aggregate is at [/api/sample](https://relay.barkingspud.workers.dev/?sample=1). Relay sends signed-out GET requests to public discovery URLs only. Findings are tallied across documents and not reported per store.
