// Relay never sends a token, but discovery documents and profiles can carry token-shaped
// values (signed JWTs, merchant ids, keys). Anything shown in a trace, returned by the API, or
// written to a shared cache goes through here first. This is pattern- and name-based: it can't
// recognize every secret, so callers also prefer Relay-written messages over upstream text.

import { depthWithin, MAX_JSON_DEPTH, parseBoundedJson } from "./limits";

// Matched against the end of a key, so `access_token` is hidden but `token_endpoint` is not.
// A few of these names are also ordinary public fields in a known context (a UCP message's
// `code`, a payment handler's `merchant_id`, a detached JWS `signature`); `publicInContext`
// lists those contexts. Everywhere else the name alone hides the value.
const SENSITIVE_NAME =
  /(token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|jwt|signature|merchant[_-]?id|authorization|cookie|session|^code|device_code|user_code|auth(?:orization)?_code|code_verifier)$/i;
// JWK members that are private or symmetric key material: EC/OKP `d`, symmetric `k`, and RSA
// `p`, `q`, `dp`, `dq`, `qi`, `oth`. They are hidden inside key-shaped objects (see `keyShaped`),
// whatever their value type; elsewhere these short names are ordinary words (`q` is usually a search).
const JWK_PRIVATE = /^(d|k|p|q|dp|dq|qi|oth)$/i;
/** Every JWK member name, public or private, used to recognize a key-shaped object even when it is malformed. */
const JWK_MEMBERS = new Set(["kty", "crv", "x", "y", "n", "e", "d", "k", "p", "q", "dp", "dq", "qi", "oth", "kid", "alg", "use", "key_ops", "x5c", "x5t", "x5u"]);
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|DPoP|Basic|Discogs)\s+[A-Za-z0-9._~+/=,-]{12,}=*/g;
const KEY_VALUE = /\b(key|secret|token|password)=([^\s,&;"']{4,})/gi;
// Prefixed API keys and tokens: `sk_…`, `sk_live_…`, `shpat_…`, `ghp_…`, `xoxb-…`, and AWS access key ids.
const LONG_SECRETISH = /\b(?:(?:sk|pk|rk)_(?:live_|test_)?[A-Za-z0-9]{12,}|(?:pat|shp[a-z]{2})_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

/** Longest free text Relay passes through from an upstream value. */
const MAX_TEXT = 1000;
/**
 * Embedded JSON (a string that is itself JSON, as in MCP text content): the longest such string
 * Relay parses, and the most it shows of one, in UTF-16 code units. Longer or rejected embedded
 * JSON is replaced by a fixed marker, never shown raw.
 */
export const MAX_EMBEDDED_CHARS = 16_384;
export const MAX_EMBEDDED_SHOWN = 2_000;

export const REDACTED = "[redacted]";
export const EMBEDDED_TOO_LONG = "[omitted: embedded JSON over Relay's size limit]";
export const EMBEDDED_TOO_DEEP = "[omitted: embedded JSON nested too deeply]";
export const EMBEDDED_INVALID = "[omitted: embedded text that looks like JSON but isn't]";

/** True for a key whose value is hidden wherever it appears, outside the known public contexts below. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_NAME.test(key) || JWK_PRIVATE.test(key);
}

/** Where a value sits: its key, the object holding it, and the object keys from the root down. */
interface Ctx {
  key?: string;
  parent?: Record<string, unknown>;
  path: readonly string[];
  keyShaped: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const PUBLIC_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * An object that looks like a JWK, even a malformed one: it has `kty` or `crv`, an RSA `n` and `e`,
 * at least two JWK member names, or it sits under a key naming keys (`keys`, `jwk`, `signing_keys`).
 */
function keyShaped(o: Record<string, unknown>, key: string | undefined): boolean {
  if ("kty" in o || "crv" in o || ("n" in o && "e" in o)) return true;
  if (key && /(^|[_-])(jwks?|keys?)$/i.test(key)) return true;
  let members = 0;
  for (const k of Object.keys(o)) if (JWK_MEMBERS.has(k) && ++members >= 2) return true;
  return false;
}

/**
 * The known public contexts for names the generic matcher would hide. Each one also checks the
 * value: a plain short token (or a safe integer) that isn't credential-shaped. Anything else under
 * these names stays hidden.
 */
function publicInContext(key: string, value: unknown, ctx: Ctx): boolean {
  const k = key.toLowerCase();
  const parentKey = ctx.path[ctx.path.length - 2];
  const plain = (v: unknown, re: RegExp) => (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && re.test(v) && !looksSecret(v) && redactString(v) === v);
  // A UCP message's or an error object's outcome code (such as `out_of_stock` or -32602).
  if (k === "code") return (parentKey === "messages" || parentKey === "error" || parentKey === "errors") && plain(value, PUBLIC_CODE);
  // A payment handler's public merchant identifier in a UCP profile.
  if (k === "merchant_id" || k === "merchantid" || k === "merchant-id") return ctx.path.includes("payment_handlers") && plain(value, PLAIN_TOKEN);
  // A detached JWS signature (JSON serialization with a protected header and no payload): public
  // verification data over a document that is published elsewhere. A signed object with its payload stays hidden.
  if (k === "signature") return !!ctx.parent && "protected" in ctx.parent && !("payload" in ctx.parent) && typeof value === "string" && /^[A-Za-z0-9_-]{16,2048}$/.test(value);
  return false;
}

function hiddenHere(key: string | undefined, value: unknown, ctx: Ctx): boolean {
  if (!key || value === null || value === undefined || value === "") return false;
  if (JWK_PRIVATE.test(key)) return ctx.keyShaped;
  return SENSITIVE_NAME.test(key) && !publicInContext(key, value, ctx);
}

export function redactValue(value: unknown, key?: string): unknown {
  if (!depthWithin(value, MAX_JSON_DEPTH)) return "[omitted: nested too deeply]";
  return redactInner(value, { key, path: key ? [key] : [], keyShaped: false }, 0);
}

function redactInner(value: unknown, ctx: Ctx, depth: number): unknown {
  // Any value type under a sensitive name is hidden: strings, numbers, booleans, objects, lists.
  if (hiddenHere(ctx.key, value, ctx)) return REDACTED;
  if (typeof value === "string") {
    // A UCP service binding's `endpoint` is the routing URL Relay may call, so the trace shows it
    // exactly as the structured endpoint fields do: in full only when it is safe to share.
    if (ctx.key === "endpoint" && ctx.path.includes("services") && /^https?:\/\//i.test(value)) return publicUrl(value);
    return redactEmbedded(value, ctx, depth);
  }
  // Array items inherit the array's key and context, so `{"secret": ["a", "b"]}` hides both.
  if (Array.isArray(value)) return value.map((v) => redactInner(v, ctx, depth + 1));
  if (isRecord(value)) {
    const shaped = keyShaped(value, ctx.key);
    const out: Record<string, unknown> = {};
    let unsafe = 0;
    for (const [k, v] of Object.entries(value)) {
      // A name that carries a recognizable credential or URL userinfo is left out with its value.
      if (unsafeName(k)) unsafe++;
      else out[k] = redactInner(v, { key: k, parent: value, path: [...ctx.path, k], keyShaped: shaped }, depth + 1);
    }
    if (unsafe) out[UNSAFE_NAMES] = `[${unsafe} field${unsafe === 1 ? "" : "s"} with a name Relay doesn't show]`;
    return out;
  }
  return value;
}

/**
 * A string that is itself JSON (as in MCP text content) is redacted structurally. Its size and its
 * nesting (counting the levels above it) are checked before it is parsed, and it is shown compact
 * and capped. Anything that starts like JSON but is too long, too deep, or not JSON gets a fixed
 * marker: it is never shown raw.
 */
function redactEmbedded(s: string, ctx: Ctx, depth: number): string {
  const t = s.trimStart();
  if (!t.startsWith("{") && !t.startsWith("[")) return redactString(s);
  if (s.length > MAX_EMBEDDED_CHARS) return EMBEDDED_TOO_LONG;
  const remaining = MAX_JSON_DEPTH - depth - 1;
  if (remaining < 1) return EMBEDDED_TOO_DEEP;
  const parsed = parseBoundedJson(s, remaining);
  if (!parsed.ok) return parsed.reason === "too-deep" ? EMBEDDED_TOO_DEEP : EMBEDDED_INVALID;
  // The parsed value keeps the context of the string that held it (its key, parent and path), so
  // an embedded key object is recognized exactly as the same object written natively would be.
  return boundedJson(redactInner(parsed.value, ctx, depth + 1), MAX_EMBEDDED_SHOWN, true);
}

/** The placeholder name under which an object's left-out field names are counted. */
const UNSAFE_NAMES = "(names not shown)";
const USERINFO = /^[^\s/@]*:[^\s/@]*@|:\/\/[^\s/]*@/;

/**
 * A field name that carries a recognizable credential or URL userinfo, decoded or not. A name that
 * can't be percent-decoded can't be checked, so it counts as unsafe (fail closed).
 */
function unsafeName(k: string): boolean {
  const d = decoded(k);
  return d === null || hasRecognizableSecret(k) || USERINFO.test(k) || hasRecognizableSecret(d);
}

/** Percent-decoded text, or null when the encoding is malformed and the text can't be decoded. */
function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** Shown in place of a URL whose spelling Relay couldn't fully decode, so couldn't check. */
export const URL_NOT_CHECKED = "[URL not shown: Relay couldn't check it]";

/** True when text carries a credential Relay recognizes (a JWT, a bearer value, a key=value secret, a prefixed API key). */
export function hasRecognizableSecret(s: string): boolean {
  return [JWT, BEARER, KEY_VALUE, LONG_SECRETISH].some((re) => new RegExp(re.source, re.flags.replace("g", "")).test(s));
}

export function redactString(s: string): string {
  return s
    // Every URL goes through the display policy; one with nothing to remove reads as written.
    .replace(URL_IN_TEXT, (u) => displayUrl(u))
    .replace(JWT, REDACTED)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(KEY_VALUE, `$1=${REDACTED}`)
    .replace(LONG_SECRETISH, REDACTED);
}

/** Longest body text Relay shows in one trace exchange, in UTF-16 code units. */
export const MAX_SHOWN_BODY = 8000;

/**
 * Redact a body for display: structurally if it is JSON within the depth limit, by pattern
 * otherwise. Output is capped at `max` code units while it is built, never by formatting
 * everything and cutting afterwards.
 */
export function redactText(text: string, max = MAX_SHOWN_BODY): string {
  const parsed = parseBoundedJson(text);
  if (parsed.ok) return boundedJson(redactValue(parsed.value), max);
  return sanitizeText(text, max);
}

/**
 * Free text from upstream or from a value Relay interpolated: redacted, URLs cleaned, length
 * capped. The input is cut before redaction, at a margin above the cap, and a token straddling
 * that cut is dropped, so a partial secret is never shown. Limits count UTF-16 code units and
 * never split a surrogate pair; malformed text is made well formed.
 */
export function sanitizeText(s: string, max = MAX_TEXT): string {
  const margin = max * 2 + 256;
  const cut = s.length > margin;
  const input = cut ? sliceUnits(s, margin).replace(/\S+$/, "") : s;
  const r = wellFormed(redactString(input));
  return r.length > max || cut ? `${sliceUnits(r, max)}…` : r;
}

/** The first `n` UTF-16 code units of `s`, one fewer when the cut would split a surrogate pair. */
export function sliceUnits(s: string, n: number): string {
  if (s.length <= n) return s;
  const end = n > 0 && isHigh(s.charCodeAt(n - 1)) && isLow(s.charCodeAt(n)) ? n - 1 : n;
  return s.slice(0, Math.max(0, end));
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** `s` with every unpaired surrogate replaced by U+FFFD, so encoding it can't throw. */
export function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * Pretty JSON of a value already checked for depth, built up to `max` code units and then
 * stopped, with a marker. Strings are cut before they are quoted. `compact` leaves out the
 * indentation and line breaks (used for embedded JSON, so formatting can't multiply its size).
 */
export function boundedJson(value: unknown, max: number, compact = false): string {
  const nl = compact ? "" : "\n";
  const step = compact ? "" : "  ";
  const colon = compact ? ":" : ": ";
  let out = "";
  let over = false;
  const push = (t: string) => {
    if (over) return;
    if (out.length + t.length <= max) out += t;
    else {
      out += sliceUnits(t, max - out.length);
      over = true;
    }
  };
  const walk = (v: unknown, indent: string, depth: number): void => {
    if (over) return;
    if (depth > MAX_JSON_DEPTH) return push(JSON.stringify("[omitted: nested too deeply]"));
    if (typeof v === "string") return push(JSON.stringify(wellFormed(sliceUnits(v, max))));
    if (typeof v === "number") return push(Number.isFinite(v) ? String(v) : "null");
    if (typeof v === "boolean" || v === null) return push(String(v));
    if (Array.isArray(v) || (v && typeof v === "object")) {
      const entries: [string | null, unknown][] = Array.isArray(v) ? v.map((x) => [null, x]) : Object.entries(v);
      if (!entries.length) return push(Array.isArray(v) ? "[]" : "{}");
      const inner = `${indent}${step}`;
      push((Array.isArray(v) ? "[" : "{") + nl);
      entries.forEach(([k, x], i) => {
        if (over) return;
        push(inner + (k === null ? "" : `${JSON.stringify(wellFormed(sliceUnits(k, 200)))}${colon}`));
        walk(x, inner, depth + 1);
        push((i < entries.length - 1 ? "," : "") + nl);
      });
      return push(indent + (Array.isArray(v) ? "]" : "}"));
    }
    push("null");
  };
  walk(value, "", 0);
  return over ? `${out}${compact ? " " : "\n"}… (the rest is not shown)` : out;
}

// ---------- Typed diagnostic values ----------

/** A short plain token: what a diagnostic may quote from a document. */
// No `@`, so a name or quoted value can't carry URL userinfo (`user:pass@host`).
const PLAIN_TOKEN = /^[A-Za-z0-9._:+\/-]{1,64}$/;

/**
 * A document value as a diagnostic sentence may name it: a short plain token or number quoted,
 * anything else (objects, lists, long or unusual text) only by its type. Never a serialized object.
 */
export function describeValue(v: unknown): string {
  if (v === undefined) return "missing";
  if (v === null || typeof v === "boolean") return String(v);
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "a number";
  if (typeof v === "string") return v === "" ? '""' : PLAIN_TOKEN.test(v) && !looksSecret(v) ? JSON.stringify(v) : "a string Relay doesn't show";
  return Array.isArray(v) ? "a list" : "an object";
}

/** A name from a document (a key, a type, a version) if it is a plain token, else a placeholder. */
export function nameOf(v: unknown): string {
  return typeof v === "string" && PLAIN_TOKEN.test(v) && !looksSecret(v) ? v : "(a name Relay doesn't show)";
}

/** A URL value in a diagnostic: shown cleaned when it is an HTTPS URL, otherwise described by type. */
export function describeUrl(v: unknown): string {
  if (typeof v !== "string") return describeValue(v);
  try {
    if (new URL(v).protocol === "https:") return displayUrl(v);
  } catch {
    /* not a URL */
  }
  return describeValue(v);
}

const CACHE_DIRECTIVE = /^(public|private|no-cache|no-store|no-transform|must-revalidate|proxy-revalidate|must-understand|immutable|(max-age|s-maxage|stale-while-revalidate|stale-if-error)=\d{1,10})$/i;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Response header values Relay keeps, reduced to the forms it expects: each kept header has its
 * own grammar (media type, known cache directives, a number, an origin, a date), and a value with a
 * recognizable credential in it is never shown. Headers Relay doesn't expect aren't kept at all.
 */
export function headerView(name: string, value: string): string {
  const v = value.trim();
  const ok =
    name === "content-length" ? /^\d{1,15}$/.test(v)
    : name === "content-type" ? /^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w.+-]+=("?)[\w.+-]+\2)*$/.test(v) && v.length <= 200
    : name === "cache-control" ? v.length <= 200 && v.split(",").every((d) => CACHE_DIRECTIVE.test(d.trim()))
    : name === "access-control-allow-origin" ? v === "*" || /^https:\/\/[a-z0-9.-]+$/i.test(v)
    : name === "retry-after" ? /^\d{1,10}$/.test(v) || HTTP_DATE.test(v)
    : name.startsWith("x-discogs-ratelimit") ? /^\d{1,10}$/.test(v)
    : false;
  return ok && !hasRecognizableSecret(v) ? v : "[not shown: unexpected value]";
}

// ---------- Shareable routing URLs ----------

const PLAIN_SEGMENT = /^[A-Za-z0-9._~-]{1,64}$/;

/**
 * True when a URL carries nothing Relay would hide: no userinfo, query or fragment, at most a
 * few short plain path segments, none of them secret-shaped. Only such URLs are written to the
 * shared cache or shown in full; others are used for routing within one request only.
 */
export function isShareableUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  // The stored and shown text must be the canonical form the URL parser produces: anything the
  // parser would remove or rewrite (dot segments, tabs, case, encodings) makes it unshareable.
  if (u.href !== raw && u.href !== `${raw}/`) return false;
  if (u.username || u.password || u.search || u.hash || /[?#@]/.test(raw.replace(/^https:\/\/[^/]*/, ""))) return false;
  const segments = u.pathname.split("/").filter(Boolean);
  return u.pathname.length <= 256 && segments.length <= 8 && segments.every((seg) => PLAIN_SEGMENT.test(seg) && !looksSecret(seg));
}

/** A routing URL for public output: as written when shareable, otherwise its origin with the rest withheld. */
export function publicUrl(raw: string): string {
  if (isShareableUrl(raw)) return displayUrl(raw);
  try {
    return `${new URL(raw).origin}/[rest not shown]`;
  } catch {
    return "[unparseable URL]";
  }
}

/**
 * A URL as Relay shows it: no userinfo, no fragment, and query values hidden when their name or
 * shape looks sensitive. Routing always uses the validated original, never this.
 */
export function displayUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "[unparseable URL]";
  }
  // Inspection fails closed: a URL whose raw spelling or any path segment can't be percent-decoded
  // can't be checked, so none of it is shown.
  const rawDecoded = decoded(raw);
  const segments = u.pathname.split("/");
  const segDecoded = segments.map(decoded);
  if (rawDecoded === null || segDecoded.includes(null)) return URL_NOT_CHECKED;
  // A path segment carrying a recognizable credential, as written or percent-decoded, is withheld.
  const cleaned = segments.map((seg, i) => (seg && (hasRecognizableSecret(seg) || hasRecognizableSecret(segDecoded[i]!)) ? REDACTED : seg));
  const pathChanged = cleaned.some((seg, i) => seg !== segments[i]);
  // Nothing to remove: keep the URL exactly as written, so exact-match checks read true. The parser
  // can drop part of the raw spelling (a dot segment, say), so that spelling is checked too, as
  // written and percent-decoded; one that fails gets the cleaned canonical form instead.
  if (!pathChanged && !/[@?#]/.test(raw) && !/\s/.test(raw) && !hasRecognizableSecret(raw) && !hasRecognizableSecret(rawDecoded)) return raw;
  if (pathChanged) u.pathname = cleaned.join("/");
  u.username = "";
  u.password = "";
  u.hash = "";
  const params = [...u.searchParams.entries()];
  if (params.length) {
    const clean = new URLSearchParams();
    for (const [k, v] of params) clean.append(k, SENSITIVE_NAME.test(k) || looksSecret(v) ? REDACTED : v);
    u.search = clean.toString();
  }
  return u.href;
}

export function looksSecret(v: string): boolean {
  return new RegExp(JWT.source).test(v) || new RegExp(LONG_SECRETISH.source).test(v) || /^[A-Za-z0-9_-]{32,}$/.test(v);
}
