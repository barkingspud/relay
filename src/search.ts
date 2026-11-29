// Sprint 2: find a pressing across record stores, signed out.
// Discovery goes through Poppy (with the 0.4 fallback). The search itself is UCP catalog search
// over MCP, made independently of the Poppy `ucp` extension: Relay has no Session identity yet,
// and the UCP extension allows UCP used on its own (UCP 2, 4). Every step lands in a trace.

import { getJson, hasCache, putJson } from "./cache";
import { inspect } from "./inspect";
import { USER_AGENT } from "./net";
import { redactText } from "./redact";
import type { Fetcher, HttpExchange, Report } from "./types";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

export const UCP_VERSION = "2026-08-25";

/**
 * Relay's UCP platform profile. A business offers the intersection of its capabilities and the
 * platform's, so a profile that declares none gets no tools at all. Relay declares only what it
 * uses: catalog search and lookup, and Ask. No checkout, no payment handlers.
 */
export function platformProfile() {
  const base = `https://ucp.dev/${UCP_VERSION}`;
  const cap = (spec: string, schema: string) => [{ version: UCP_VERSION, spec: `${base}/specification/${spec}/`, schema: `${base}/schemas/${schema}` }];
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        "dev.ucp.shopping": [{ version: UCP_VERSION, spec: `${base}/specification/overview/`, transport: "mcp", schema: `${base}/services/shopping/mcp.openrpc.json` }],
      },
      capabilities: {
        "dev.ucp.shopping.catalog.search": cap("shopping/catalog", "shopping/catalog_search.json"),
        "dev.ucp.shopping.catalog.lookup": cap("shopping/catalog", "shopping/catalog_lookup.json"),
        "dev.ucp.common.ask": cap("common/ask", "common/ask.json"),
      },
      payment_handlers: {},
    },
  };
}
const TIMEOUT_MS = 10000;

// ---------- Query parsing ----------

export const GRADES = ["M", "NM", "VG+", "VG", "G+", "G", "F", "P"] as const;
export type Grade = (typeof GRADES)[number];

export interface ParsedQuery {
  raw: string;
  /** What goes to the store's catalog search. */
  text: string;
  maxPriceMinor: number | null;
  minGrade: Grade | null;
  /** Pressing hints, matched against listing text, never sent as filters. */
  hints: string[];
}

/** Phrases in a description that state the pressing itself, not its history ("originally released in 1977"). */
const HINT_IN_DESCRIPTION: Record<string, RegExp> = {
  original: /\b(original|first|1st) (us |uk |japan(ese)? )?(press|pressing)\b|\boriginal (19[4-9]\d|20[0-2]\d) (us |uk )?(press|pressing|release)\b/i,
  US: /\b(US|USA) (original |first |1st )?(press|pressing|issue)\b/,
  mono: /\bmono (press|pressing|mix|lp|edition)\b/i,
};

const HINT_WORDS: Record<string, RegExp> = {
  original: /\b(original|orig\.?|first (press|pressing)|1st (press|pressing))\b/i,
  reissue: /\b(reissue|repress|re-?press)\b/i,
  US: /\b(US|USA|U\.S\.A?\.?)(?![A-Za-z])/,
  UK: /\b(uk|u\.k\.)\b/i,
  Japan: /\b(japan|japanese|obi)\b/i,
  mono: /\bmono\b/i,
  stereo: /\bstereo\b/i,
  sealed: /\bsealed\b/i,
};

export function parseQuery(raw: string): ParsedQuery {
  let rest = ` ${raw} `;
  let maxPriceMinor: number | null = null;
  const price = /\b(?:under|below|less than|max|<)\s*\$?\s*(\d+(?:\.\d{1,2})?)\b/i.exec(rest);
  if (price) {
    maxPriceMinor = Math.round(Number(price[1]) * 100);
    rest = rest.replace(price[0], " ");
  }
  let minGrade: Grade | null = null;
  const grade = /(?:^|[\s,(])(M|NM|VG\+|VG|G\+)(?=[\s,)]|$)/.exec(rest);
  if (grade) {
    minGrade = grade[1] as Grade;
    rest = rest.replace(grade[0], " ");
  }
  const hints: string[] = [];
  for (const [name, re] of Object.entries(HINT_WORDS)) {
    if (re.test(rest)) {
      hints.push(name);
      rest = rest.replace(new RegExp(re.source, re.flags.includes("i") ? "gi" : "g"), " ");
    }
  }
  const text = rest
    .replace(/\b(pressing|press|copy|vinyl|lp|record|condition|cd|compact disc|cassette)\b/gi, " ")
    .replace(/[,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { raw, text: text || raw.trim(), maxPriceMinor, minGrade, hints };
}

/** Find a sleeve/media grade in listing text, e.g. "Media: VG+ / Sleeve: VG". Returns the media grade when labelled. */
export function gradeIn(text: string): Grade | null {
  const media = /\b(?:media|vinyl|record|disc)\s*(?:condition|grade)?\s*[:\-]?\s*(M|NM|Near Mint|VG\+|VG|G\+|Mint)(?![A-Za-z+])/i.exec(text);
  const any = media ?? /(?:^|[\s(/,:-])(NM|VG\+|VG|G\+|Near Mint)(?![A-Za-z+])/.exec(text);
  if (!any) return null;
  const g = any[1]!.toUpperCase();
  if (g === "NEAR MINT") return "NM";
  if (g === "MINT") return "M";
  return (GRADES as readonly string[]).includes(g) ? (g as Grade) : null;
}

export function gradeAtLeast(g: Grade, min: Grade): boolean {
  return GRADES.indexOf(g) <= GRADES.indexOf(min);
}

// ---------- UCP catalog search over MCP ----------

export interface Listing {
  store: string;
  storeName: string;
  productId: string;
  variantId: string | null;
  title: string;
  variantTitle: string | null;
  priceMinor: number | null;
  currency: string | null;
  available: boolean | null;
  url: string | null;
  image: string | null;
  sku: string | null;
  barcodes: string[];
  grade: Grade | null;
  matched: string[];
  missed: string[];
  /** One part of the title is exactly the search ("Miles Davis - Kind of Blue", not "What Kind of Blue Are You?"). */
  exactTitle: boolean;
  discogs: DiscogsMatch | null;
}

export interface DiscogsMatch {
  releaseId: number | null;
  url: string;
  title: string | null;
  how: "barcode" | "title" | "search-link";
}

export interface StoreResult {
  store: string;
  storeName: string | null;
  discovery: Pick<Report, "verdict" | "headline" | "declaredVersion" | "chosenVersion" | "fallback" | "signedOutOnly">;
  endpoint: string | null;
  status: "ok" | "no-ucp" | "no-poppy" | "error";
  note: string;
  exchanges: HttpExchange[];
  found: number;
}

export interface SearchResponse {
  query: ParsedQuery;
  searchedAt: string;
  profile: string;
  stores: StoreResult[];
  listings: Listing[];
  discogs: { enabled: boolean; note: string; exchanges: HttpExchange[] };
}

export async function searchStores(
  raw: string,
  domains: string[],
  opts: { fetcher?: Fetcher; profileUrl: string; discogs?: DiscogsAuth; now?: Date },
): Promise<SearchResponse> {
  const base = opts.fetcher ?? fetch;
  const now = opts.now ?? new Date();
  const query = parseQuery(raw);
  // Count every outbound request, Cache API calls included, against the Workers per-invocation limit.
  const budget: Budget = { used: 0 };
  const fetcher: Fetcher = (url, init) => {
    budget.used++;
    return base(url, init);
  };
  const cacheCall = () => {
    if (hasCache()) budget.used++;
  };

  // Discovery documents change rarely: one cache entry holds the whole store set's discovery for an hour.
  const discoveryKey = `discovery:v2:${domains.map((d) => d.toLowerCase()).sort().join(",")}`;
  cacheCall();
  const known = (await getJson<Record<string, Report>>(discoveryKey)) ?? {};
  let fresh = false;
  const discover = async (domain: string): Promise<{ report: Report; cached: boolean }> => {
    const hit = known[domain.toLowerCase()];
    if (hit) return { report: hit, cached: true };
    const report = await inspect(domain, fetcher, now, { fallback04: true, signedOutOnly: true });
    if (report.verdict !== "error") {
      known[domain.toLowerCase()] = report;
      fresh = true;
    }
    return { report, cached: false };
  };
  const perStore = await Promise.all(domains.map((d) => searchOne(d, query, fetcher, opts.profileUrl, discover)));
  if (fresh) {
    cacheCall();
    await putJson(discoveryKey, known, 3600);
  }
  const listings = perStore.flatMap((r) => r.listings);
  // Exact title phrase first, then pressing hints matched, then in stock, then cheapest. This orders records, not stores.
  listings.sort(
    (a, b) =>
      Number(b.exactTitle) - Number(a.exactTitle) ||
      b.matched.length - a.matched.length ||
      Number(b.available !== false) - Number(a.available !== false) ||
      (a.priceMinor ?? Infinity) - (b.priceMinor ?? Infinity),
  );
  const discogs = await matchDiscogs(listings, fetcher, opts.discogs, budget, cacheCall);
  return { query, searchedAt: now.toISOString(), profile: opts.profileUrl, stores: perStore.map((r) => r.store), listings, discogs };
}

async function searchOne(
  domain: string,
  query: ParsedQuery,
  fetcher: Fetcher,
  profileUrl: string,
  discover: (domain: string) => Promise<{ report: Report; cached: boolean }>,
): Promise<{ store: StoreResult; listings: Listing[] }> {
  const { report, cached } = await discover(domain);
  const store: StoreResult = {
    store: report.host ?? domain,
    storeName: report.organization?.name ?? null,
    discovery: {
      verdict: report.verdict,
      headline: report.headline,
      declaredVersion: report.declaredVersion,
      chosenVersion: report.chosenVersion,
      fallback: report.fallback,
      signedOutOnly: report.signedOutOnly,
    },
    endpoint: report.ucp?.mcpEndpoint ?? null,
    status: "ok",
    note: "",
    exchanges: [],
    found: 0,
  };
  if (report.verdict !== "usable") {
    store.status = "no-poppy";
    store.note = report.headline;
    return { store, listings: [] };
  }
  if (!report.ucp?.mcpEndpoint || !report.ucp.capabilities.includes("dev.ucp.shopping.catalog.search")) {
    store.status = "no-ucp";
    store.note = "The store doesn't offer UCP catalog search over MCP.";
    return { store, listings: [] };
  }

  const catalog: Json = {
    query: query.text,
    context: { address_country: "US", currency: "USD", language: "en", intent: `Looking for a vinyl record: ${query.raw}` },
    pagination: { limit: 20 },
  };
  if (query.maxPriceMinor != null) catalog.filters = { price: { max: query.maxPriceMinor } };
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "search_catalog", arguments: { meta: { "ucp-agent": { profile: profileUrl } }, catalog } },
  };
  const { exchange, json } = await postJsonRpc(fetcher, report.ucp.mcpEndpoint, body, profileUrl);
  store.exchanges.push(exchange);
  const result = extractResult(json);
  if (!result.ok) {
    store.status = "error";
    store.note = result.error;
    return { store, listings: [] };
  }
  const listings = toListings(result.data, store.store, store.storeName ?? store.store, query);
  store.found = listings.length;
  store.note = `${listings.length} listing${listings.length === 1 ? "" : "s"} from UCP catalog search${report.fallback ? ", found through the 0.4 fallback" : ""}${cached ? " (discovery reused from the last hour)" : ""}.`;
  return { store, listings };
}

async function postJsonRpc(fetcher: Fetcher, url: string, body: unknown, profileUrl: string): Promise<{ exchange: HttpExchange; json: unknown }> {
  const started = Date.now();
  const exchange: HttpExchange = { method: "POST", url, status: null, headers: {}, ms: 0, requestBody: JSON.stringify(body, null, 2) };
  try {
    const res = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": USER_AGENT,
        "ucp-agent": `profile="${profileUrl}"`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    exchange.status = res.status;
    const ct = res.headers.get("content-type") ?? "";
    if (ct) exchange.headers["content-type"] = ct;
    const text = (await res.text()).slice(0, 2_000_000);
    const json = parseRpcBody(text, ct);
    exchange.body = shorten(redactText(json ? JSON.stringify(json) : text));
    exchange.ms = Date.now() - started;
    return { exchange, json: json ?? { httpStatus: res.status } };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = err instanceof Error ? (err.name === "TimeoutError" ? `Timed out after ${TIMEOUT_MS / 1000}s` : err.message) : String(err);
    return { exchange, json: null };
  }
}

/** JSON, or the last `data:` event of a Streamable HTTP SSE response. */
export function parseRpcBody(text: string, contentType: string): unknown {
  if (/event-stream/i.test(contentType) || /^\s*(event|data):/m.test(text)) {
    const datas = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    for (let i = datas.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(datas[i]!);
      } catch {
        /* keep looking */
      }
    }
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function extractResult(json: unknown): { ok: true; data: Json } | { ok: false; error: string } {
  if (!isObj(json)) return { ok: false, error: "No JSON-RPC response." };
  if (isObj(json.error)) return { ok: false, error: `JSON-RPC error ${String(json.error.code ?? "")}: ${String(json.error.message ?? "unknown")}` };
  if (typeof json.httpStatus === "number") return { ok: false, error: `HTTP ${json.httpStatus} without a JSON-RPC body.` };
  const result = json.result;
  if (!isObj(result)) return { ok: false, error: "The response has no result." };
  if (isObj(result.structuredContent)) return checkUcpStatus(result.structuredContent);
  if (Array.isArray(result.content))
    for (const c of result.content)
      if (isObj(c) && c.type === "text" && isStr(c.text))
        try {
          const parsed: unknown = JSON.parse(c.text);
          if (isObj(parsed)) return checkUcpStatus(parsed);
        } catch {
          if (result.isError === true) return { ok: false, error: c.text.slice(0, 300) };
        }
  return { ok: false, error: "The result has no catalog content." };
}

function checkUcpStatus(data: Json): { ok: true; data: Json } | { ok: false; error: string } {
  const ucp = isObj(data.ucp) ? data.ucp : null;
  if (ucp?.status === "error") {
    const msgs = Array.isArray(data.messages) ? data.messages.filter(isObj).map((m) => String(m.content ?? m.code ?? "")).join("; ") : "";
    return { ok: false, error: `UCP error${msgs ? `: ${msgs}` : ""}` };
  }
  return { ok: true, data };
}

function money(v: unknown): { amount: number; currency: string | null } | null {
  if (!isObj(v)) return null;
  const amount = typeof v.amount === "number" ? v.amount : typeof v.amount === "string" && /^\d+$/.test(v.amount) ? Number(v.amount) : null;
  return amount == null ? null : { amount, currency: isStr(v.currency) ? v.currency : null };
}

function descText(d: unknown): string {
  if (isStr(d)) return d;
  if (isObj(d)) return [d.plain, d.text, d.html, d.markdown].filter(isStr).join(" ").replace(/<[^>]+>/g, " ");
  return "";
}

const STOPWORDS = new Set(["the", "a", "an", "of", "and", "&", "by", "on", "in", "lp", "vinyl"]);

/** True when one part of the title ("Artist - Title [Format]") is exactly what was searched for. */
export function titleIs(title: string, wanted: string[]): boolean {
  if (!wanted.length) return false;
  return title
    .split(/\s[-–—:|]\s|[:[\]()/]/)
    .some((part) => {
      const w = words(part);
      return w.length === wanted.length && w.every((x, i) => x === wanted[i]);
    });
}

export function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOPWORDS.has(w));
}

/** What a listing is, from its title, variant and type. Records are what we're after. */
export type Format = "vinyl" | "cd" | "cassette" | "digital" | "merch" | "video" | "other";
export function formatOf(text: string): Format {
  if (/\b(t-?shirt|tee|hoodie|sweatshirt|tote|hat|cap|poster|slipmat|sticker|mug|socks|pin|patch|apparel)\b/i.test(text)) return "merch";
  if (/\b(dvd|blu-?ray|4k|uhd|vhs|film|movie)\b/i.test(text)) return "video";
  if (/\b(mp3|flac|wav|aiff|digital (album|download|track)|download)\b/i.test(text)) return "digital";
  if (/\b(vinyl|lp|2lp|3lp|12"|12 inch|7"|7 inch|10"|record)\b/i.test(text)) return "vinyl";
  if (/\b(cd|compact disc|2cd)\b/i.test(text)) return "cd";
  if (/\b(cassette|tape|mc)\b/i.test(text)) return "cassette";
  return "other";
}

export function toListings(data: Json, store: string, storeName: string, query: ParsedQuery): Listing[] {
  const products = Array.isArray(data.products) ? data.products.filter(isObj) : [];
  const wanted = words(query.text);
  const wantsCd = /\b(cd|compact disc)\b/i.test(query.raw);
  const out: Listing[] = [];
  for (const p of products) {
    const title = isStr(p.title) ? p.title : "(untitled)";
    // Relevance: every word of the search must be in the title. Stores' search is broad; Relay is strict.
    const titleWords = new Set(words(title));
    if (!wanted.every((w) => titleWords.has(w))) continue;
    const description = descText(p.description);
    const media = Array.isArray(p.media) ? p.media.filter(isObj) : [];
    const image = media.find((m) => isStr(m.url))?.url as string | undefined;
    const productType = isStr(p.product_type) ? p.product_type : "";
    const tags = Array.isArray(p.tags) ? p.tags.filter(isStr) : [];
    const variants = Array.isArray(p.variants) && p.variants.length ? p.variants.filter(isObj) : [{}];
    // Variants of one product collapse into one listing: the cheapest that fits.
    let best: Listing | null = null;
    for (const v of variants) {
      const price = money(v.price) ?? money(isObj(p.price_range) ? p.price_range.min : null);
      if (query.maxPriceMinor != null && price && price.amount > query.maxPriceMinor) continue;
      const variantTitle = isStr(v.title) && !/^default title$/i.test(v.title) ? v.title : null;
      const format = formatOf([variantTitle, title, productType, ...tags].filter(Boolean).join(" "));
      if (format === "merch" || format === "digital" || format === "cassette" || format === "video") continue;
      if (format === "cd" && !wantsCd) continue;
      const grade = gradeIn([variantTitle, title, description].filter(Boolean).join(" \n "));
      if (query.minGrade && grade && !gradeAtLeast(grade, query.minGrade)) continue;
      // Pressing hints are judged on the title and variant only: descriptions of reissues
      // often say "originally released in 1977".
      const named = [title, variantTitle].filter(Boolean).join(" ");
      const matched: string[] = [];
      const missed: string[] = [];
      if (query.minGrade) (grade ? matched : missed).push(grade ? `${grade} (wanted ${query.minGrade} or better)` : `grade (wanted ${query.minGrade} or better)`);
      for (const h of query.hints) (HINT_WORDS[h]!.test(named) || HINT_IN_DESCRIPTION[h]?.test(description) ? matched : missed).push(h);
      const barcodes = Array.isArray(v.barcodes) ? v.barcodes.map((b) => (isObj(b) ? (b.value ?? b.code ?? b.barcode) : b)).filter(isStr) : [];
      const listing: Listing = {
        store,
        storeName,
        productId: isStr(p.id) ? p.id : "",
        variantId: isStr(v.id) ? v.id : null,
        title,
        variantTitle,
        priceMinor: price && price.amount > 0 ? price.amount : null,
        currency: price?.currency ?? null,
        available: isObj(v.availability) && typeof v.availability.available === "boolean" ? v.availability.available : null,
        url: isStr(v.url) ? v.url : isStr(p.url) ? p.url : null,
        image: image ?? null,
        sku: isStr(v.sku) ? v.sku : null,
        barcodes,
        grade,
        matched,
        missed,
        exactTitle: titleIs(title, wanted),
        discogs: null,
      };
      const better =
        !best ||
        listing.matched.length > best.matched.length ||
        (listing.matched.length === best.matched.length && (listing.priceMinor ?? Infinity) < (best.priceMinor ?? Infinity));
      if (better) best = listing;
    }
    if (best) out.push(best);
  }
  return out;
}

function shorten(t: string): string {
  return t.length > 8000 ? `${t.slice(0, 8000)}\n… (${t.length - 8000} more characters not shown)` : t;
}

// ---------- Discogs ----------

/** Workers on the free plan may make 50 outbound requests per invocation; keep a margin. */
const REQUEST_BUDGET = 46;
interface Budget {
  used: number;
}

const DISCOGS_LOOKUPS = 6;
const DISCOGS_CACHE_KEY = "discogs:answers:v1";
const DISCOGS_GAP_MS = 300;
const DISCOGS_HEADERS = ["x-discogs-ratelimit", "x-discogs-ratelimit-used", "x-discogs-ratelimit-remaining", "retry-after"];

/** Relay's own Discogs application credentials (consumer key and secret), used for database search only. */
export interface DiscogsAuth {
  key: string;
  secret: string;
}

export function discogsSearchLink(q: string): string {
  return `https://www.discogs.com/search/?q=${encodeURIComponent(q)}&type=all&format_exact=Vinyl`;
}

/** "Miles Davis - Kind Of Blue [180 Gram] (Mono)" -> { artist: "Miles Davis", title: "Kind Of Blue" }. */
export function splitArtistTitle(raw: string): { artist: string | null; title: string } {
  const clean = raw
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/^pre-?order:?\s*/i, "")
    .replace(/\b(vinyl|lp|2lp|3lp|180 ?g(ram)?|exclusive|remaster(ed)?|reissue)\b/gi, " ")
    .replace(/\/.*$/, " ")
    .replace(/\s+/g, " ")
    .trim();
  const m = /^(.+?)\s*(?:\s[-–—]\s|:\s)\s*(.+)$/.exec(clean);
  return m ? { artist: m[1]!.trim(), title: m[2]!.trim() } : { artist: null, title: clean };
}

/** Barcodes from the listing, or an all-digit SKU that looks like a UPC/EAN (11-digit UPCs often lose their leading 0). */
export function barcodeCandidates(l: Pick<Listing, "barcodes" | "sku">): string[] {
  const out = l.barcodes.map((b) => b.replace(/\D/g, "")).filter((b) => /^\d{8,14}$/.test(b));
  if (l.sku && /^\d{11,13}$/.test(l.sku)) out.push(l.sku.length === 11 ? `0${l.sku}` : l.sku);
  return [...new Set(out)];
}

async function matchDiscogs(
  listings: Listing[],
  fetcher: Fetcher,
  auth: DiscogsAuth | undefined,
  budget: Budget,
  cacheCall: () => void,
): Promise<{ enabled: boolean; note: string; exchanges: HttpExchange[] }> {
  const exchanges: HttpExchange[] = [];
  for (const l of listings) {
    const { artist, title } = splitArtistTitle(l.title);
    l.discogs = { releaseId: null, url: discogsSearchLink(artist ? `${artist} ${title}` : title), title: null, how: "search-link" };
  }
  if (!auth?.key || !auth.secret) return { enabled: false, note: "Discogs matching is off (no Discogs app key set), so each result links to a Discogs search instead.", exchanges };

  // Discogs answers (misses too) are kept for a day in one cache entry, so repeat searches cost Discogs nothing.
  cacheCall();
  const answers = (await getJson<Record<string, DiscogsMatch | null>>(DISCOGS_CACHE_KEY)) ?? {};
  let fresh = false;
  const state = { limited: false, calls: 0, budgetHit: false };
  const seen = new Map<string, DiscogsMatch | null>();
  const lookup = async (key: string, params: Record<string, string>, how: DiscogsMatch["how"]) => {
    if (seen.has(key)) return seen.get(key)!;
    const url = `https://api.discogs.com/database/search?${new URLSearchParams({ ...params, per_page: "3" })}`;
    if (url in answers) {
      const m = answers[url] ?? null;
      exchanges.push({ method: "GET", url, status: 200, headers: { "x-relay-cache": "hit" }, ms: 0, body: m ? `cached: ${m.title ?? m.releaseId}` : "cached: no match" });
      seen.set(key, m);
      return m;
    }
    if (state.limited || state.calls >= DISCOGS_LOOKUPS) return null;
    // Leave room for the cache write at the end.
    if (budget.used + 2 > REQUEST_BUDGET) {
      state.budgetHit = true;
      return null;
    }
    if (state.calls++ > 0) await new Promise((r) => setTimeout(r, DISCOGS_GAP_MS));
    const r = await discogsFetch(fetcher, auth, url, how, exchanges, state);
    if (r.ok) {
      answers[url] = r.match;
      fresh = true;
    }
    seen.set(key, r.match);
    return r.match;
  };
  // Best matches first, so the lookup budget goes to the listings people will look at.
  for (const l of listings) {
    let m: DiscogsMatch | null = null;
    for (const barcode of barcodeCandidates(l)) {
      m = await lookup(`b:${barcode}`, { barcode, type: "release" }, "barcode");
      if (m) break;
    }
    if (!m && l.exactTitle) {
      const { artist, title } = splitArtistTitle(l.title);
      const params: Record<string, string> = artist ? { artist, release_title: title, type: "release", format: "Vinyl" } : { q: title, type: "release", format: "Vinyl" };
      m = await lookup(`t:${artist ?? ""}|${title}`.toLowerCase(), params, "title");
    }
    if (m) l.discogs = m;
  }
  if (fresh) {
    cacheCall();
    await putJson(DISCOGS_CACHE_KEY, answers, 86400);
  }
  const matched = listings.filter((l) => l.discogs?.releaseId).length;
  const rest = `${listings.length - matched} listing${listings.length - matched === 1 ? "" : "s"} link to a Discogs search instead (matched ${matched})`;
  return {
    enabled: true,
    note: state.limited
      ? `Discogs is rate-limiting right now, so ${rest}. Discogs counts requests per network address, and Cloudflare Workers share theirs, so this depends on other traffic too.`
      : state.budgetHit
        ? `Relay ran out of outbound requests for this search (Cloudflare allows 50), so ${rest}. A repeat search reuses cached discovery and does better.`
        : `Matched ${matched} of ${listings.length} listings to Discogs releases (barcode first, then artist and title for exact titles; title matches are a best guess).`,
    exchanges,
  };
}

async function discogsFetch(
  fetcher: Fetcher,
  auth: DiscogsAuth,
  url: string,
  how: DiscogsMatch["how"],
  exchanges: HttpExchange[],
  state: { limited: boolean },
): Promise<{ ok: boolean; match: DiscogsMatch | null }> {
  const started = Date.now();
  // The key and secret go in a header, never in the URL, so the trace can show the URL as is.
  const exchange: HttpExchange = { method: "GET", url, status: null, headers: {}, ms: 0 };
  exchanges.push(exchange);
  try {
    const res = await fetcher(url, {
      method: "GET",
      headers: { authorization: `Discogs key=${auth.key}, secret=${auth.secret}`, "user-agent": USER_AGENT, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    exchange.status = res.status;
    exchange.ms = Date.now() - started;
    for (const h of DISCOGS_HEADERS) {
      const v = res.headers.get(h);
      if (v) exchange.headers[h] = v;
    }
    const text = await res.text();
    if (res.status === 429) state.limited = true;
    if (!res.ok) {
      exchange.body = shorten(redactText(text));
      return { ok: false, match: null };
    }
    const j: unknown = JSON.parse(text);
    const results = isObj(j) && Array.isArray(j.results) ? j.results.filter(isObj) : [];
    exchange.body = `${results.length} result(s)${results[0] ? `; first: ${String(results[0].title ?? "")} (${String(results[0].id ?? "")})` : ""}`;
    const first = results[0];
    if (!first || typeof first.id !== "number") return { ok: true, match: null };
    return { ok: true, match: { releaseId: first.id, url: `https://www.discogs.com/release/${first.id}`, title: isStr(first.title) ? first.title : null, how } };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = err instanceof Error ? err.message : String(err);
    return { ok: false, match: null };
  }
}
