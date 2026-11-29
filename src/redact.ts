// Relay never sends a token, but discovery documents and profiles can carry token-shaped
// values (signed JWTs, merchant ids, keys). Anything shown in a trace, returned by the API, or
// written to a shared cache goes through here first. This is pattern- and name-based: it can't
// recognize every secret, so callers also prefer Relay-written messages over upstream text.

import { depthWithin, MAX_JSON_DEPTH } from "./limits";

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

/** Redact a body for display: structurally if it is JSON, by pattern otherwise. */
export function redactText(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(redactValue(parsed), null, 2);
  } catch {
    return redactString(text);
  }
}

/** Free text from upstream or from a value Relay interpolated: redacted, URLs cleaned, length capped. */
export function sanitizeText(s: string, max = MAX_TEXT): string {
  const r = redactString(s);
  return r.length > max ? `${r.slice(0, max)}…` : r;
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

function looksSecret(v: string): boolean {
  return new RegExp(JWT.source).test(v) || new RegExp(LONG_SECRETISH.source).test(v) || /^[A-Za-z0-9_-]{32,}$/.test(v);
}
