// Relay never sends a token, but discovery documents and profiles can carry token-shaped
// values (signed JWTs, merchant ids, keys). Anything shown in a trace goes through here first.

// Matched against the end of a key, so `access_token` is hidden but `token_endpoint` is not.
const SENSITIVE_KEY = /(token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|jwt|signature|merchant[_-]?id|^code|device_code|user_code|^d|^k)$/i;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|DPoP)\s+[A-Za-z0-9._~+/-]{12,}=*/g;
const LONG_SECRETISH = /\b(?:sk|pk|rk|pat|shp[a-z]{2})_[A-Za-z0-9]{12,}\b/g;

export const REDACTED = "[redacted]";

export function redactValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key && SENSITIVE_KEY.test(key) && value.length > 0) return REDACTED;
    return redactString(value);
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k);
    return out;
  }
  return value;
}

export function redactString(s: string): string {
  return s.replace(JWT, REDACTED).replace(BEARER, `$1 ${REDACTED}`).replace(LONG_SECRETISH, REDACTED);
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
