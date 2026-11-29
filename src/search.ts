// Sprint 2: find a pressing across record stores, signed out.
// Discovery goes through Poppy (with the 0.4 fallback). The search itself is UCP catalog search
// over MCP, made independently of the Poppy `ucp` extension: Relay has no Session identity yet,
// and the UCP extension allows UCP used on its own (UCP 2, 4). Every step lands in a trace.

import { getJson, putJson } from "./cache";
import { inspectWithRouting, type Routing } from "./inspect";
import { cancelBody, type Coverage, Invocation, isCut, mapLimit, MAX_JSON_DEPTH, outcomeOf, parseBoundedJson, readBounded, STORE_CONCURRENCY } from "./limits";
import { checkDestination, fetchErrorText, normalizeHost, USER_AGENT } from "./net";
import { boundedJson, displayUrl, EMBEDDED_TOO_DEEP, EMBEDDED_TOO_LONG, hasRecognizableSecret, headerView, isShareableUrl, looksSecret, MAX_EMBEDDED_CHARS, MAX_SHOWN_BODY, nameOf, publicUrl, sanitizeText, sliceUnits, wellFormed } from "./redact";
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
/** Largest catalog search response Relay reads from one store (20 products requested). */
export const MAX_MCP_BYTES = 2 * 1024 * 1024;
/** Largest Discogs search response Relay reads (3 results requested). */
export const MAX_DISCOGS_BYTES = 256 * 1024;
/**
 * Caps on what Relay processes from one catalog response, whatever the store sends back. Character
 * caps count UTF-16 code units. `descriptionFieldChars` bounds each description field before the
 * fields are joined and HTML is stripped; `descriptionChars` bounds the result.
 */
export const CATALOG_LIMITS = {
  products: 50,
  variantsPerProduct: 100,
  tags: 50,
  media: 10,
  barcodes: 10,
  titleChars: 300,
  descriptionFieldChars: 5000,
  descriptionChars: 5000,
} as const;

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
  /**
   * `incomplete`: Relay's request budget or deadline ran out before this store was done.
   * `error`: the store itself failed (including its own timeout); Relay's limits weren't the cause.
   */
  status: "ok" | "no-ucp" | "no-poppy" | "error" | "incomplete";
  note: string;
  exchanges: HttpExchange[];
  found: number;
  /** True when the store sent more products or variants than Relay processes from one response. */
  capped: boolean;
}

export interface SearchResponse {
  query: ParsedQuery;
  searchedAt: string;
  profile: string;
  stores: StoreResult[];
  listings: Listing[];
  discogs: DiscogsResult;
  /** Store entries that weren't valid domains. They are counted, not echoed. */
  rejectedStores: number;
  /** Whether every store was searched, and every eligible Discogs lookup made, within the request's limits. */
  coverage: Coverage & { storesIncomplete: number; enrichmentIncomplete: boolean };
}

export interface DiscogsResult {
  enabled: boolean;
  /** False when Relay's own limits stopped an eligible lookup. A Discogs refusal (429, redirect) isn't a limit. */
  complete: boolean;
  note: string;
  exchanges: HttpExchange[];
}

/**
 * What a search keeps about a store between requests: validated routing and a public summary.
 * Never a full trace. Written to the shared cache only when its endpoint is shareable (see
 * `isShareableUrl`); otherwise it is used for the current request and rediscovered next time.
 */
interface DiscoveryRecord {
  host: string;
  storeName: string | null;
  discovery: StoreResult["discovery"];
  /** Validated at discovery and checked again by the destination policy on every use. */
  mcpEndpoint: string | null;
  /** Catalog search offered, decided from the profile's full capability list. */
  catalogSearch: boolean;
}

/**
 * v5: records are rebuilt field by field on read, and an endpoint is kept only in its canonical
 * form. v4 (which could hold a non-canonical endpoint) and earlier records are never read.
 */
const DISCOVERY_NAMESPACE = "discovery:v5";
/** Largest cached JSON entry (discovery records, Discogs answers) Relay reads back. */
const MAX_CACHED_JSON_BYTES = 256 * 1024;

/** Stores a search was asked for: normalized, de-duplicated, capped. Invalid entries are counted, never echoed. */
export function canonicalStores(raw: string[], max: number): { stores: string[]; invalid: number } {
  const seen = new Set<string>();
  let invalid = 0;
  for (const r of raw) {
    const n = normalizeHost(r);
    if ("error" in n) invalid++;
    else seen.add(n.host);
  }
  return { stores: [...seen].sort().slice(0, max), invalid };
}

export async function searchStores(
  raw: string,
  domains: string[],
  opts: { fetcher?: Fetcher; profileUrl: string; discogs?: DiscogsAuth; now?: Date; invocation?: Invocation },
): Promise<SearchResponse> {
  const base = opts.fetcher ?? fetch;
  const now = opts.now ?? new Date();
  const inv = opts.invocation ?? new Invocation();
  const fetcher = inv.fetcher(base);
  const query = parseQuery(raw);
  const { stores, invalid } = canonicalStores(domains, Number.MAX_SAFE_INTEGER);

  // Discovery documents change rarely: one cache entry holds the store set's routing records for an hour.
  // Cache reads and writes are waited for no longer than the request has left.
  const discoveryKey = `${DISCOVERY_NAMESPACE}:${stores.join(",")}`;
  const read = inv.cacheOp() ? await inv.within(getJson<Record<string, unknown>>(discoveryKey, cacheRead(inv))) : null;
  const known: Record<string, DiscoveryRecord> = {};
  if (read?.ok && isObj(read.value))
    for (const [k, v] of Object.entries(read.value)) {
      const record = stores.includes(k) ? readRecord(k, v) : null;
      if (record) known[k] = record;
    }
  let fresh = false;
  const discover = async (domain: string): Promise<Discovered> => {
    const hit = known[domain];
    if (hit) return { record: hit, cached: true, cut: false, timedOut: false };
    const { report, routing, cut, timedOut } = await inspectWithRouting(domain, base, now, { fallback04: true, signedOutOnly: true, invocation: inv });
    const record = toRecord(report, routing);
    // Only complete answers with shareable routing are kept: an error, a discovery cut short by a
    // limit or by a store's own timeout, or an endpoint that may carry something sensitive is
    // rediscovered next time.
    if (report.verdict !== "error" && !cut && !timedOut && (record.mcpEndpoint === null || isShareableUrl(record.mcpEndpoint))) {
      known[domain] = record;
      fresh = true;
    }
    return { record, cached: false, cut, timedOut };
  };
  const perStore = await mapLimit(stores, STORE_CONCURRENCY, (d) => searchOne(d, query, fetcher, opts.profileUrl, discover, inv));
  if (fresh && inv.cacheOp()) await inv.within(putJson(discoveryKey, known, 3600, { live: () => !inv.expired() }));
  const listings = perStore.flatMap((r) => r.listings);
  // Exact title phrase first, then pressing hints matched, then in stock, then cheapest. This orders records, not stores.
  listings.sort(
    (a, b) =>
      Number(b.exactTitle) - Number(a.exactTitle) ||
      b.matched.length - a.matched.length ||
      Number(b.available !== false) - Number(a.available !== false) ||
      (a.priceMinor ?? Infinity) - (b.priceMinor ?? Infinity),
  );
  const discogs = await matchDiscogs(listings, fetcher, opts.discogs, inv);
  const storeResults = perStore.map((r) => r.store);
  const storesIncomplete = storeResults.filter((st) => st.status === "incomplete").length;
  const coverage = inv.coverage();
  return {
    // The query as the response shows it: what was typed, with any recognizable credential redacted.
    query: { ...query, raw: sanitizeText(query.raw, 200), text: sanitizeText(query.text, 200) },
    searchedAt: now.toISOString(),
    profile: opts.profileUrl,
    stores: storeResults,
    listings,
    discogs,
    rejectedStores: invalid,
    // One completion result: the response, the page, and the cache decision all read this.
    coverage: { ...coverage, complete: coverage.complete && storesIncomplete === 0 && discogs.complete, storesIncomplete, enrichmentIncomplete: !discogs.complete },
  };
}

function toRecord(report: Report, routing: Routing): DiscoveryRecord {
  return {
    host: report.host ?? "",
    storeName: report.organization?.name ?? null,
    discovery: {
      verdict: report.verdict,
      headline: report.headline,
      declaredVersion: report.declaredVersion,
      chosenVersion: report.chosenVersion,
      fallback: report.fallback,
      signedOutOnly: report.signedOutOnly,
    },
    mcpEndpoint: routing.mcpEndpoint,
    catalogSearch: routing.catalogSearch,
  };
}

interface Discovered {
  record: DiscoveryRecord;
  cached: boolean;
  cut: boolean;
  /** A discovery request hit the store's own timeout: an upstream failure, not a finding about the store. */
  timedOut: boolean;
}

/** Options for reading a cached JSON entry: bounded in size and time, and never decoded once the request has no time left. */
function cacheRead(inv: Invocation) {
  return { live: () => !inv.expired(), deadline: inv.signal, maxBytes: MAX_CACHED_JSON_BYTES };
}

const VERDICTS: readonly Report["verdict"][] = ["usable", "not-usable", "not-found", "error"];
const isVerdict = (v: unknown): v is Report["verdict"] => VERDICTS.some((x) => x === v);
/** Text a fresh record could hold: a string within its cap, with no recognizable credential in it. */
const safeText = (v: unknown, max: number): v is string => isStr(v) && v.length <= max && !hasRecognizableSecret(v);
const safeTextOrNull = (v: unknown, max: number): v is string | null => v === null || safeText(v, max);

/**
 * A cached record rebuilt from the fields a fresh one has, each checked for its type and form.
 * Anything else in the entry is dropped; an entry with a missing or malformed field is not used.
 * The endpoint must be canonical and shareable, and it is checked by the destination policy again on use.
 */
function readRecord(host: string, v: unknown): DiscoveryRecord | null {
  if (!isObj(v) || v.host !== host || !isObj(v.discovery)) return null;
  const { verdict, headline, declaredVersion, chosenVersion, fallback, signedOutOnly } = v.discovery;
  const { storeName, mcpEndpoint, catalogSearch } = v;
  if (!isVerdict(verdict) || !safeText(headline, 1001) || !safeTextOrNull(declaredVersion, 41)) return null;
  if (!(chosenVersion === null || (isStr(chosenVersion) && /^\d{1,3}\.\d{1,3}$/.test(chosenVersion)))) return null;
  if (typeof fallback !== "boolean" || typeof signedOutOnly !== "boolean" || typeof catalogSearch !== "boolean") return null;
  if (!safeTextOrNull(storeName, 201)) return null;
  if (!(mcpEndpoint === null || (isStr(mcpEndpoint) && isShareableUrl(mcpEndpoint)))) return null;
  return { host, storeName, discovery: { verdict, headline, declaredVersion, chosenVersion, fallback, signedOutOnly }, mcpEndpoint, catalogSearch };
}

async function searchOne(
  domain: string,
  query: ParsedQuery,
  fetcher: Fetcher,
  profileUrl: string,
  discover: (domain: string) => Promise<Discovered>,
  inv: Invocation,
): Promise<{ store: StoreResult; listings: Listing[] }> {
  const { record, cached, cut, timedOut } = await discover(domain);
  // Revalidated on every use, cached or not: the endpoint must still pass the destination policy.
  const endpoint = record.mcpEndpoint && checkDestination(record.mcpEndpoint).ok ? record.mcpEndpoint : null;
  const store: StoreResult = {
    store: record.host || domain,
    storeName: record.storeName,
    discovery: record.discovery,
    endpoint: endpoint ? publicUrl(endpoint) : null,
    status: "ok",
    note: "",
    exchanges: [],
    found: 0,
    capped: false,
  };
  if (cut) {
    store.status = "incomplete";
    store.note = limitNote(inv);
    return { store, listings: [] };
  }
  if (timedOut) {
    // One of the store's discovery documents didn't answer in time: the store failed, so what
    // discovery concluded from the rest isn't a finding about it (and isn't cached).
    store.status = "error";
    store.note = "One of the store's discovery documents didn't answer in time, so Relay didn't search it.";
    return { store, listings: [] };
  }
  if (record.discovery.verdict === "error") {
    // Discovery failed on the store's side (unreachable, timed out, bad body): not a missing document.
    store.status = "error";
    store.note = record.discovery.headline;
    return { store, listings: [] };
  }
  if (record.discovery.verdict !== "usable") {
    store.status = "no-poppy";
    store.note = record.discovery.headline;
    return { store, listings: [] };
  }
  if (!endpoint || !record.catalogSearch) {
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
  const { exchange, json } = await postJsonRpc(fetcher, endpoint, body, profileUrl, inv);
  store.exchanges.push(exchange);
  if (isCut(exchange.outcome)) {
    store.status = "incomplete";
    store.note = limitNote(inv);
    return { store, listings: [] };
  }
  if (exchange.outcome) {
    store.status = "error";
    store.note = exchange.outcome === "timeout" ? "The store's catalog search didn't answer in time." : (exchange.error ?? "The catalog search failed.");
    return { store, listings: [] };
  }
  const result = extractResult(json);
  if (!result.ok) {
    store.status = "error";
    store.note = result.error;
    return { store, listings: [] };
  }
  const listings = toListings(result.data, store.store, store.storeName ?? store.store, query);
  store.found = listings.length;
  store.capped = catalogCapped(result.data);
  store.note = `${listings.length} listing${listings.length === 1 ? "" : "s"} from UCP catalog search${record.discovery.fallback ? ", found through the 0.4 fallback" : ""}${cached ? " (discovery reused from the last hour)" : ""}${store.capped ? `. Relay read the first ${CATALOG_LIMITS.products} products and ${CATALOG_LIMITS.variantsPerProduct} variants of each` : ""}.`;
  return { store, listings };
}

function limitNote(inv: Invocation): string {
  return inv.stoppedBy === "deadline" || (inv.stoppedBy === null && inv.expired())
    ? `Not searched: Relay's ${Math.round(inv.deadlineMs / 1000)}s time budget for this request ran out first.`
    : `Not searched: Relay's budget of ${inv.limit} outbound operations for this request ran out first.`;
}

async function postJsonRpc(
  fetcher: Fetcher,
  url: string,
  body: unknown,
  profileUrl: string,
  inv: Invocation,
): Promise<{ exchange: HttpExchange; json: unknown }> {
  const started = Date.now();
  const exchange: HttpExchange = { method: "POST", url: publicUrl(url), status: null, headers: {}, ms: 0, requestBody: sanitizeText(JSON.stringify(body, null, 2), 4000) };
  const timeoutMs = inv.timeoutMs(TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);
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
      signal,
    });
    exchange.status = res.status;
    const ct = res.headers.get("content-type") ?? "";
    if (ct) exchange.headers["content-type"] = headerView("content-type", ct);
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res.body);
      exchange.ms = Date.now() - started;
      return { exchange, json: { httpStatus: res.status } };
    }
    const read = await readBounded(res, MAX_MCP_BYTES, { upstream: signal, deadline: inv.signal });
    exchange.ms = Date.now() - started;
    if (!read.ok) {
      exchange.error = read.error.message;
      exchange.outcome = read.error.kind;
      if (read.error.kind === "deadline") inv.curtail("deadline");
      return { exchange, json: null };
    }
    const json = parseRpcBody(read.text, ct);
    // Built from the depth-checked value by `traceView`, which checks every upstream value it keeps
    // before Relay's own summaries are added, then formatted up to a fixed size. It isn't passed
    // through `redactValue` afterwards: that would treat Relay's summaries as upstream text.
    exchange.body = json ? boundedJson(traceView(json), MAX_SHOWN_BODY) : "[not shown: the body isn't JSON-RPC]";
    return { exchange, json: json ?? { httpStatus: res.status } };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = fetchErrorText(err, timeoutMs);
    exchange.outcome = outcomeOf(err);
    return { exchange, json: null };
  }
}

/**
 * A response as the trace shows it: only known JSON-RPC, MCP and UCP fields, each in its approved
 * form. Error text written by the store (JSON-RPC error messages and data, tool error content, UCP
 * message content) is free-form and can't be reliably redacted, so it is omitted, as is any field
 * Relay doesn't know (only its name is listed). Codes, `isError`, the UCP status and the shape stay
 * visible. A tool error's content is summarized without being parsed. Other text content that is
 * JSON is shown through the same UCP projection whether or not `isError` is set; anything else is
 * summarized, never echoed. Every upstream value kept is checked here (`publicToken`, numbers, or
 * names through `nameOf`); every other string in the result is written by Relay.
 */
export function traceView(json: unknown): unknown {
  if (!isObj(json)) return Array.isArray(json) ? "[a JSON list, not a JSON-RPC response]" : OMITTED;
  const out: Json = {};
  if (json.jsonrpc === "2.0") out.jsonrpc = "2.0";
  if (typeof json.id === "number" || publicToken(json.id)) out.id = json.id;
  if ("error" in json) out.error = errorView(json.error);
  if (isObj(json.result)) out.result = resultView(json.result);
  return withOmitted(out, json, ["jsonrpc", "id", "error", "result"]);
}

function resultView(r: Json): Json {
  const out: Json = {};
  const toolError = r.isError === true;
  if (typeof r.isError === "boolean") out.isError = r.isError;
  if (Array.isArray(r.content))
    out.content = toolError ? `[${r.content.length} content item${r.content.length === 1 ? "" : "s"} from a tool error, not shown]` : r.content.slice(0, 20).map(contentView);
  if ("structuredContent" in r) out.structuredContent = isObj(r.structuredContent) ? ucpView(r.structuredContent) : OMITTED;
  return withOmitted(out, r, ["isError", "content", "structuredContent"]);
}

function contentView(c: unknown): unknown {
  if (!isObj(c)) return OMITTED;
  const type = c.type === "text" || c.type === "resource" || c.type === "image" ? c.type : "other";
  if (!isStr(c.text)) return { type };
  // The diagnostic view parses text with the same input and remaining-depth limits as other
  // embedded JSON. Catalog extraction (`extractResult`) parses it separately, under the MCP body cap.
  if (/^\s*[[{]/.test(c.text)) {
    if (c.text.length > MAX_EMBEDDED_CHARS) return { type, text: EMBEDDED_TOO_LONG };
    const parsed = parseBoundedJson(c.text, MCP_TEXT_DEPTH);
    if (!parsed.ok && parsed.reason === "too-deep") return { type, text: EMBEDDED_TOO_DEEP };
    if (parsed.ok && isObj(parsed.value)) return { type, text: "[JSON, shown parsed below]", parsed: ucpView(parsed.value) };
  }
  return { type, text: `[omitted: ${c.text.length} characters of text from the store]` };
}

/** An error object keeps its code only, when it is a number or a short code. */
function errorView(e: unknown): unknown {
  if (!isObj(e)) return OMITTED;
  const code = typeof e.code === "number" && Number.isSafeInteger(e.code) ? e.code : publicToken(e.code) ? e.code : null;
  return { code, message: OMITTED };
}

const PUBLIC_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
/** An upstream code, version, status or id the trace may show: a short plain token that isn't credential-shaped. */
const publicToken = (v: unknown, re: RegExp = PUBLIC_CODE): v is string => isStr(v) && re.test(v) && !looksSecret(v) && !hasRecognizableSecret(v);
const OMITTED = "[omitted: text from the store]";
/** Nesting left for MCP text content, which sits four levels down (response, result, content, item). */
const MCP_TEXT_DEPTH = MAX_JSON_DEPTH - 5;
/** The pagination fields a catalog trace shows, each with the one type it may have. */
const PAGINATION_FIELDS: Record<string, "number" | "boolean"> = {
  limit: "number",
  offset: "number",
  page: "number",
  page_size: "number",
  total: "number",
  total_count: "number",
  count: "number",
  has_more: "boolean",
  has_next_page: "boolean",
  has_previous_page: "boolean",
};

/**
 * Catalog or UCP content as the trace shows it: the UCP version and status, message codes and
 * types with their content omitted, an error's code, pagination numbers, and products summarized
 * (their values reach the page only through validated listings). Other fields are named, not shown.
 */
function ucpView(data: Json): Json {
  const out: Json = {};
  if (isObj(data.ucp)) {
    const ucp: Json = {};
    for (const k of ["version", "status"]) {
      const v = data.ucp[k];
      if (publicToken(v)) ucp[k] = v;
    }
    out.ucp = ucp;
  }
  if (Array.isArray(data.messages))
    out.messages = data.messages.slice(0, 20).map((m) => (isObj(m) ? { ...(publicToken(m.code) ? { code: m.code } : {}), ...(publicToken(m.type, /^[a-z_]{1,32}$/) ? { type: m.type } : {}), content: OMITTED } : OMITTED));
  if ("error" in data) out.error = errorView(data.error);
  if (Array.isArray(data.products)) out.products = `[${data.products.length} product${data.products.length === 1 ? "" : "s"}, shown as listings]`;
  if (isObj(data.pagination)) out.pagination = Object.fromEntries(Object.entries(data.pagination).filter(([k, v]) => Object.prototype.hasOwnProperty.call(PAGINATION_FIELDS, k) && typeof v === PAGINATION_FIELDS[k] && (typeof v !== "number" || Number.isFinite(v))).slice(0, 10));
  return withOmitted(out, data, ["ucp", "messages", "error", "products", "pagination"]);
}

/** Adds the names (never the values) of fields the projection left out. */
function withOmitted(out: Json, from: Json, known: string[]): Json {
  const other = Object.keys(from).filter((k) => !known.includes(k));
  if (other.length) out.omitted = `[${other.length} other field${other.length === 1 ? "" : "s"} not shown: ${other.slice(0, 10).map(nameOf).join(", ")}${other.length > 10 ? ", …" : ""}]`;
  return out;
}

/** JSON, or the last `data:` event of a Streamable HTTP SSE response. */
export function parseRpcBody(text: string, contentType: string): unknown {
  if (/event-stream/i.test(contentType) || /^\s*(event|data):/m.test(text)) {
    const datas = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    for (let i = datas.length - 1; i >= 0; i--) {
      const parsed = parseBoundedJson(datas[i]!);
      if (parsed.ok) return parsed.value;
    }
    return null;
  }
  const parsed = parseBoundedJson(text);
  return parsed.ok ? parsed.value : null;
}

export function extractResult(json: unknown): { ok: true; data: Json } | { ok: false; error: string } {
  if (!isObj(json)) return { ok: false, error: "No JSON-RPC response." };
  // Upstream error text isn't passed through: only a numeric code.
  if (isObj(json.error)) return { ok: false, error: `The store answered with JSON-RPC error${typeof json.error.code === "number" ? ` ${json.error.code}` : ""}.` };
  if (typeof json.httpStatus === "number") return { ok: false, error: `HTTP ${json.httpStatus} without a JSON-RPC body.` };
  const result = json.result;
  if (!isObj(result)) return { ok: false, error: "The response has no result." };
  if (isObj(result.structuredContent)) return checkUcpStatus(result.structuredContent);
  if (Array.isArray(result.content))
    for (const c of result.content)
      if (isObj(c) && c.type === "text" && isStr(c.text))
        {
          const parsed = parseBoundedJson(c.text);
          if (parsed.ok && isObj(parsed.value)) return checkUcpStatus(parsed.value);
          if (!parsed.ok && result.isError === true) return { ok: false, error: "The store's catalog tool reported an error." };
        }
  return { ok: false, error: "The result has no catalog content." };
}

function checkUcpStatus(data: Json): { ok: true; data: Json } | { ok: false; error: string } {
  const ucp = isObj(data.ucp) ? data.ucp : null;
  if (ucp?.status === "error") {
    // Only short machine codes are shown, never free-form message content.
    const codes = Array.isArray(data.messages)
      ? data.messages.filter(isObj).map((m) => m.code).filter((c): c is string => publicToken(c)).slice(0, 5)
      : [];
    return { ok: false, error: `UCP error${codes.length ? `: ${codes.join(", ")}` : ""}` };
  }
  return { ok: true, data };
}

function money(v: unknown): { amount: number; currency: string | null } | null {
  if (!isObj(v)) return null;
  const amount = typeof v.amount === "number" ? v.amount : typeof v.amount === "string" && /^\d+$/.test(v.amount) ? Number(v.amount) : null;
  return amount == null ? null : { amount, currency: isStr(v.currency) ? v.currency : null };
}

/** Description text: each field is cut to its cap before fields are joined and HTML is stripped. */
export function descText(d: unknown): string {
  const cap = (s: string) => sliceUnits(s, CATALOG_LIMITS.descriptionFieldChars);
  if (isStr(d)) return sliceUnits(cap(d).replace(/<[^>]+>/g, " "), CATALOG_LIMITS.descriptionChars);
  if (isObj(d)) return sliceUnits([d.plain, d.text, d.html, d.markdown].filter(isStr).map(cap).join(" ").replace(/<[^>]+>/g, " "), CATALOG_LIMITS.descriptionChars);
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
  const L = CATALOG_LIMITS;
  const products = Array.isArray(data.products) ? data.products.slice(0, L.products).filter(isObj) : [];
  const wanted = words(query.text);
  const wantsCd = /\b(cd|compact disc)\b/i.test(query.raw);
  const out: Listing[] = [];
  for (const p of products) {
    const title = isStr(p.title) ? sanitizeText(p.title, L.titleChars) : "(untitled)";
    // Relevance: every word of the search must be in the title. Stores' search is broad; Relay is strict.
    const titleWords = new Set(words(title));
    if (!wanted.every((w) => titleWords.has(w))) continue;
    const description = descText(p.description);
    const media = Array.isArray(p.media) ? p.media.slice(0, L.media).filter(isObj) : [];
    const image = media.find((m) => isStr(m.url))?.url as string | undefined;
    const productType = isStr(p.product_type) ? p.product_type.slice(0, 100) : "";
    const tags = Array.isArray(p.tags) ? p.tags.slice(0, L.tags).filter(isStr).map((t) => t.slice(0, 100)) : [];
    const variants = Array.isArray(p.variants) && p.variants.length ? p.variants.slice(0, L.variantsPerProduct).filter(isObj) : [{}];
    // Variants of one product collapse into one listing: the cheapest that fits.
    let best: Listing | null = null;
    for (const v of variants) {
      const price = money(v.price) ?? money(isObj(p.price_range) ? p.price_range.min : null);
      if (query.maxPriceMinor != null && price && price.amount > query.maxPriceMinor) continue;
      const variantTitle = isStr(v.title) && !/^default title$/i.test(v.title) ? sanitizeText(v.title, L.titleChars) : null;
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
      const barcodes = Array.isArray(v.barcodes) ? v.barcodes.slice(0, L.barcodes).map((b) => gtin(isObj(b) ? (b.value ?? b.code ?? b.barcode) : b)).filter((b): b is string => b !== null) : [];
      const listing: Listing = {
        store,
        storeName,
        productId: identifier(p.id) ?? "",
        variantId: identifier(v.id),
        title,
        variantTitle,
        priceMinor: price && price.amount > 0 ? price.amount : null,
        currency: price?.currency && /^[A-Z]{3}$/.test(price.currency) ? price.currency : null,
        available: isObj(v.availability) && typeof v.availability.available === "boolean" ? v.availability.available : null,
        url: safeLink(isStr(v.url) ? v.url : isStr(p.url) ? p.url : null),
        image: safeLink(image ?? null),
        sku: isStr(v.sku) && /^[A-Za-z0-9._/ -]{1,64}$/.test(v.sku) && !hasRecognizableSecret(v.sku) ? v.sku : null,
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

/** True when a catalog response holds more products or variants than Relay processes. */
function catalogCapped(data: Json): boolean {
  const products = Array.isArray(data.products) ? data.products : [];
  return products.length > CATALOG_LIMITS.products || products.slice(0, CATALOG_LIMITS.products).some((p) => isObj(p) && Array.isArray(p.variants) && p.variants.length > CATALOG_LIMITS.variantsPerProduct);
}

/**
 * A barcode in a supported GTIN form (8, 12, 13, or 14 digits, spaces and hyphens allowed between
 * digits), as its digits. Anything else is left out, never cut down to fit.
 */
export function gtin(v: unknown): string | null {
  if (!isStr(v) || v.length > 32) return null;
  const digits = v.trim().replace(/[ -]/g, "");
  return /^(\d{8}|\d{12,14})$/.test(digits) ? digits : null;
}

/**
 * A product or variant id in the plain forms catalogs use (such as gid://shop/Product/1). An id in
 * another form, or one that carries a recognizable credential, is left out, never cut down or rewritten.
 */
function identifier(v: unknown): string | null {
  return isStr(v) && /^[A-Za-z0-9:/._~-]{1,200}$/.test(v) && !hasRecognizableSecret(v) ? v : null;
}

/** A product or image link as Relay passes it to the page: HTTPS only, cleaned like any shown URL, and left out when it carries a recognizable credential. */
function safeLink(u: string | null): string | null {
  if (!u || hasRecognizableSecret(u)) return null;
  try {
    if (new URL(u).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return displayUrl(u);
}

// ---------- Discogs ----------

const DISCOGS_LOOKUPS = 6;
/** v4: entries are rebuilt field by field on read, and keys are checked. v3 and earlier entries are never read again. */
const DISCOGS_CACHE_KEY = "discogs:answers:v4";
const DISCOGS_GAP_MS = 300;
/** The only origin that ever receives Relay's Discogs credentials. */
export const DISCOGS_API_ORIGIN = "https://api.discogs.com";
const DISCOGS_HEADERS = ["x-discogs-ratelimit", "x-discogs-ratelimit-used", "x-discogs-ratelimit-remaining", "retry-after"];

/** Relay's own Discogs application credentials (consumer key and secret), used for database search only. */
export interface DiscogsAuth {
  key: string;
  secret: string;
}

/** A fallback search link. Malformed text is made well formed first, so encoding it can't throw. */
export function discogsSearchLink(q: string): string {
  return `https://www.discogs.com/search/?q=${encodeURIComponent(wellFormed(q))}&type=all&format_exact=Vinyl`;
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
  inv: Invocation,
): Promise<DiscogsResult> {
  const exchanges: HttpExchange[] = [];
  for (const l of listings) {
    const { artist, title } = splitArtistTitle(l.title);
    l.discogs = { releaseId: null, url: discogsSearchLink(artist ? `${artist} ${title}` : title), title: null, how: "search-link" };
  }
  if (!auth?.key || !auth.secret) return { enabled: false, complete: true, note: "Discogs matching is off (no Discogs app key set), so each result links to a Discogs search instead.", exchanges };

  // Discogs answers (misses too) are kept for a day in one cache entry, so repeat searches cost Discogs nothing.
  const cachedRead = inv.cacheOp() ? await inv.within(getJson<Record<string, unknown>>(DISCOGS_CACHE_KEY, cacheRead(inv))) : null;
  const answers: Record<string, DiscogsMatch | null> = {};
  if (cachedRead?.ok && isObj(cachedRead.value))
    for (const [k, v] of Object.entries(cachedRead.value).slice(0, 2000)) {
      if (!isDiscogsKey(k)) continue;
      const answer = readAnswer(v);
      if (answer !== undefined) answers[k] = answer;
    }
  let fresh = false;
  const state = { limited: false, calls: 0, budgetHit: false, redirected: false };
  const seen = new Map<string, DiscogsMatch | null>();
  const lookup = async (key: string, params: Record<string, string>, how: DiscogsMatch["how"]) => {
    if (seen.has(key)) return seen.get(key)!;
    const url = `${DISCOGS_API_ORIGIN}/database/search?${new URLSearchParams({ ...params, per_page: "3" })}`;
    if (url in answers) {
      const m = answers[url] ?? null;
      exchanges.push({ method: "GET", url: displayUrl(url), status: 200, headers: { "x-relay-cache": "hit" }, ms: 0, body: m ? `cached: ${m.title ?? m.releaseId}` : "cached: no match" });
      seen.set(key, m);
      return m;
    }
    if (state.limited || state.redirected || state.calls >= DISCOGS_LOOKUPS) return null;
    // Leave room for the cache write at the end. An eligible lookup refused here is planned work
    // skipped, so it marks the response incomplete (and keeps it out of the response cache).
    const refused = inv.exhausted(1);
    if (refused) {
      state.budgetHit = true;
      inv.curtail(refused);
      return null;
    }
    if (state.calls++ > 0) {
      await new Promise((r) => setTimeout(r, Math.min(DISCOGS_GAP_MS, inv.remainingMs())));
      // The deadline passed during the pause between lookups: this lookup is planned work skipped.
      if (inv.expired()) {
        state.budgetHit = true;
        inv.curtail("deadline");
        return null;
      }
    }
    const r = await discogsFetch(fetcher, auth, url, how, exchanges, state, inv);
    // Cut short by the request's own budget or deadline (at the fetch or while reading the body):
    // the lookup wasn't made, so enrichment is incomplete like a refused one.
    if (r.cut) state.budgetHit = true;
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
  if (fresh && inv.cacheOp()) await inv.within(putJson(DISCOGS_CACHE_KEY, answers, 86400, { live: () => !inv.expired() }));
  const matched = listings.filter((l) => l.discogs?.releaseId).length;
  const rest = `${listings.length - matched} listing${listings.length - matched === 1 ? "" : "s"} link to a Discogs search instead (matched ${matched})`;
  return {
    enabled: true,
    complete: !state.budgetHit,
    note: state.redirected
      ? `Discogs answered with a redirect, which Relay doesn't follow with its credentials, so ${rest}.`
      : state.limited
        ? `Discogs is rate-limiting right now, so ${rest}. Discogs counts requests per network address, and Cloudflare Workers share theirs, so this depends on other traffic too.`
        : state.budgetHit
          ? `Relay ran out of outbound requests or time for this search, so ${rest}. A repeat search reuses cached discovery and does better.`
          : `Matched ${matched} of ${listings.length} listings to Discogs releases (barcode first, then artist and title for exact titles; title matches are a best guess).`,
    exchanges,
  };
}

const DISCOGS_PARAMS = new Set(["barcode", "type", "per_page", "artist", "release_title", "format", "q"]);

/** A cached answer's key: a Discogs search URL Relay builds, with only the parameters it uses, each plain. */
function isDiscogsKey(k: string): boolean {
  if (!k.startsWith(`${DISCOGS_API_ORIGIN}/database/search?`) || k.length > 1000) return false;
  const params = [...new URLSearchParams(k.slice(k.indexOf("?") + 1)).entries()];
  return params.every(([n, v]) => DISCOGS_PARAMS.has(n) && v.length <= 300 && !hasRecognizableSecret(v)) && params.some(([n, v]) => n === "per_page" && v === "3");
}

/**
 * A cached answer rebuilt from the fields Relay writes: no match (null), or a positive integer
 * release id, its canonical Discogs URL, a short title, and how it matched. `undefined` means the
 * entry isn't valid and is skipped.
 */
function readAnswer(v: unknown): DiscogsMatch | null | undefined {
  if (v === null) return null;
  if (!isObj(v)) return undefined;
  const { releaseId, url, title, how } = v;
  if (typeof releaseId !== "number" || !Number.isSafeInteger(releaseId) || releaseId <= 0) return undefined;
  const canonical = `https://www.discogs.com/release/${releaseId}`;
  if (url !== canonical || (how !== "barcode" && how !== "title") || !safeTextOrNull(title, 301)) return undefined;
  return { releaseId, url: canonical, title, how };
}

async function discogsFetch(
  fetcher: Fetcher,
  auth: DiscogsAuth,
  url: string,
  how: DiscogsMatch["how"],
  exchanges: HttpExchange[],
  state: { limited: boolean; redirected: boolean },
  inv: Invocation,
): Promise<{ ok: boolean; match: DiscogsMatch | null; cut?: boolean }> {
  const started = Date.now();
  // The key and secret go in a header, never in the URL, so the trace can show the URL as is.
  const exchange: HttpExchange = { method: "GET", url: displayUrl(url), status: null, headers: {}, ms: 0 };
  exchanges.push(exchange);
  // Credentials only ever go to the fixed Discogs API origin, over HTTPS.
  let origin: string | null = null;
  try {
    origin = new URL(url).origin;
  } catch {
    /* handled below */
  }
  if (origin !== DISCOGS_API_ORIGIN) {
    exchange.error = "Relay only sends its Discogs credentials to the Discogs API.";
    return { ok: false, match: null };
  }
  const timeoutMs = inv.timeoutMs(TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetcher(url, {
      method: "GET",
      // Never follow a redirect: it would carry the Authorization header somewhere else.
      redirect: "manual",
      headers: { authorization: `Discogs key=${auth.key}, secret=${auth.secret}`, "user-agent": USER_AGENT, accept: "application/json" },
      signal,
    });
    exchange.status = res.status;
    for (const h of DISCOGS_HEADERS) {
      const v = res.headers.get(h);
      if (v) exchange.headers[h] = headerView(h, v);
    }
    // Workers return the 3xx itself under redirect: "manual". Status 0 (an opaque redirect in other
    // runtimes) and a response that was somehow followed are refused the same way.
    if ((res.status >= 300 && res.status < 400) || res.status === 0 || res.redirected) {
      cancelBody(res.body);
      state.redirected = true;
      exchange.ms = Date.now() - started;
      exchange.error = "Discogs answered with a redirect; Relay doesn't follow it with credentials.";
      return { ok: false, match: null };
    }
    if (res.status === 429) state.limited = true;
    const read = await readBounded(res, MAX_DISCOGS_BYTES, { upstream: signal, deadline: inv.signal });
    exchange.ms = Date.now() - started;
    if (!read.ok) {
      exchange.error = read.error.message;
      exchange.outcome = read.error.kind;
      if (read.error.kind === "deadline") inv.curtail("deadline");
      return { ok: false, match: null, cut: isCut(read.error.kind) };
    }
    if (!res.ok) {
      // A Relay-written summary, not the upstream body.
      exchange.body = res.status === 429 ? "Discogs: too many requests." : `Discogs answered HTTP ${res.status}.`;
      return { ok: false, match: null };
    }
    const parsed = parseBoundedJson(read.text);
    if (!parsed.ok) {
      exchange.error = "Discogs sent a body that isn't valid JSON.";
      return { ok: false, match: null };
    }
    const j = parsed.value;
    const results = isObj(j) && Array.isArray(j.results) ? j.results.slice(0, 3).filter(isObj) : [];
    const first = results[0];
    const title = first && isStr(first.title) ? sanitizeText(first.title, 300) : null;
    exchange.body = `${results.length} result(s)${first ? `; first: ${title ?? ""} (${typeof first.id === "number" ? first.id : ""})` : ""}`;
    if (!first || typeof first.id !== "number" || !Number.isSafeInteger(first.id) || first.id <= 0) return { ok: true, match: null };
    return { ok: true, match: { releaseId: first.id, url: `https://www.discogs.com/release/${first.id}`, title, how } };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = fetchErrorText(err, timeoutMs);
    exchange.outcome = outcomeOf(err);
    return { ok: false, match: null, cut: isCut(exchange.outcome) };
  }
}
