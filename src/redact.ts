// Relay never sends a token, but discovery documents and profiles can carry token-shaped
// values (signed JWTs, merchant ids, keys). Anything shown in a trace, returned by the API, or
// written to a shared cache goes through here first. This is pattern- and name-based: it can't
// recognize every secret, so callers also prefer Relay-written messages over upstream text.

import { depthWithin, MAX_JSON_DEPTH, parseBoundedJson } from "./limits";

// Matched against the end of a key, so `access_token` is hidden but `token_endpoint` is not.
const SENSITIVE_NAME =
  /(token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|jwt|signature|merchant[_-]?id|authorization|cookie|session|^code|device_code|user_code)$/i;
// Private JWK members: EC/OKP `d`, symmetric `k`, and RSA `p`, `q`, `dp`, `dq`, `qi`, `oth`.
// Applied to JSON keys only, not URL query names (where `q` is usually a search).
const JWK_PRIVATE = /^(d|k|p|q|dp|dq|qi|oth)$/i;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|DPoP|Basic|Discogs)\s+[A-Za-z0-9._~+/=,-]{12,}=*/g;
const KEY_VALUE = /\b(key|secret|token|password)=([^\s,&;"']{4,})/gi;
const LONG_SECRETISH = /\b(?:sk|pk|rk|pat|shp[a-z]{2})_[A-Za-z0-9]{12,}\b/g;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

/** Longest free text Relay passes through from an upstream value. */
const MAX_TEXT = 1000;

export const REDACTED = "[redacted]";

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_NAME.test(key) || JWK_PRIVATE.test(key);
}

export function redactValue(value: unknown, key?: string): unknown {
  if (!depthWithin(value, MAX_JSON_DEPTH)) return "[omitted: nested too deeply]";
  return redactInner(value, key, 0);
}

function redactInner(value: unknown, key: string | undefined, depth: number): unknown {
  if (typeof value === "string") {
    if (key && isSensitiveKey(key) && value.length > 0) return REDACTED;
    return redactEmbedded(value, depth);
  }
  if (key && isSensitiveKey(key) && value && typeof value === "object") return REDACTED;
  // Array items inherit the array's key, so `{"secret": ["a", "b"]}` hides both.
  if (Array.isArray(value)) return value.map((v) => redactInner(v, key, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactInner(v, k, depth + 1);
    return out;
  }
  return value;
}

/** A string that is itself JSON (as in MCP text content) is redacted structurally. */
function redactEmbedded(s: string, depth: number): string {
  const t = s.trim();
  if (depth < MAX_JSON_DEPTH && (t.startsWith("{") || t.startsWith("["))) {
    try {
      const inner: unknown = JSON.parse(t);
      if (inner && typeof inner === "object" && depthWithin(inner, MAX_JSON_DEPTH - depth)) return JSON.stringify(redactInner(inner, undefined, depth + 1));
    } catch {
      /* not JSON: fall through */
    }
  }
  return redactString(s);
}

export function redactString(s: string): string {
  return s
    // Only URLs that carry userinfo, a query, or a fragment are rewritten; others read as written.
    .replace(URL_IN_TEXT, (u) => (/[@?#]/.test(u) ? displayUrl(u) : u))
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
 * stopped, with a marker. Strings are cut before they are quoted.
 */
export function boundedJson(value: unknown, max: number): string {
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
      const inner = `${indent}  `;
      push(Array.isArray(v) ? "[\n" : "{\n");
      entries.forEach(([k, x], i) => {
        if (over) return;
        push(inner + (k === null ? "" : `${JSON.stringify(wellFormed(sliceUnits(k, 200)))}: `));
        walk(x, inner, depth + 1);
        push(i < entries.length - 1 ? ",\n" : "\n");
      });
      return push(indent + (Array.isArray(v) ? "]" : "}"));
    }
    push("null");
  };
  walk(value, "", 0);
  return over ? `${out}\n… (the rest is not shown)` : out;
}

// ---------- Typed diagnostic values ----------

/** A short plain token: what a diagnostic may quote from a document. */
const PLAIN_TOKEN = /^[A-Za-z0-9._:@+\/-]{1,64}$/;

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

/** Response header values Relay keeps, reduced to the forms it expects. */
export function headerView(name: string, value: string): string {
  const v = value.trim();
  const ok =
    name === "content-length" ? /^\d{1,15}$/.test(v)
    : name === "content-type" ? /^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w.+-]+=("?)[\w.+-]+\2)*$/.test(v) && v.length <= 200
    : name === "cache-control" ? /^[\w=, -]{1,200}$/.test(v)
    : name === "access-control-allow-origin" ? v === "*" || /^https:\/\/[a-z0-9.-]+$/i.test(v)
    : /^[\w.=, -]{1,60}$/.test(v);
  return ok ? v : "[not shown: unexpected value]";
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
  // Nothing to remove: keep the URL exactly as written, so exact-match checks read true.
  if (!/[@?#]/.test(raw) && !/\s/.test(raw)) return raw;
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
