// Fetching public discovery URLs: HTTPS only, no private addresses, nothing sent but a GET.

import { cancelBody, type Invocation, isLimitError, outcomeOf, parseBoundedJson, readBounded } from "./limits";
import { boundedJson, displayUrl, headerView, MAX_SHOWN_BODY, redactValue } from "./redact";
import type { Fetcher, HttpExchange } from "./types";

export const USER_AGENT = "RunoutRelay/0.1 (+https://github.com/barkingspud/relay)";
const TIMEOUT_MS = 8000;
/** Largest discovery document (poppy.json, metadata, UCP profile) Relay reads. */
export const MAX_DISCOVERY_BYTES = 512 * 1024;
const SHOWN_BODY_CHARS = 6000;
const KEPT_HEADERS = ["content-type", "location", "cache-control", "content-length", "access-control-allow-origin"];

/**
 * Turn what someone typed into a hostname, or explain why not.
 * Accepts "example.com", "https://example.com/anything". Rejects ports, IP literals,
 * and names that point inside a network (spec 3: no loopback, private, or link-local addresses).
 */
export function normalizeHost(input: string): { host: string } | { error: string } {
  let raw = input.trim();
  if (!raw) return { error: "Enter a domain, such as example.com." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "That doesn't look like a domain." };
  }
  if (url.protocol !== "https:") return { error: "Poppy discovery is HTTPS only (spec 3)." };
  if (url.port) return { error: "Relay only inspects domains on the default HTTPS port." };
  if (url.username || url.password) return { error: "Leave credentials out of the domain." };
  const host = url.hostname.toLowerCase();
  const reason = hostBlockReason(host);
  if (reason) return { error: reason };
  return { host };
}

/**
 * The one destination policy for every outbound request: HTTPS, the default port, no userinfo,
 * a domain name (never an IP literal in any spelling the URL parser accepts), and no local or
 * internal names. The URL parser canonicalizes the host first, so decimal, hex, and octal IPv4
 * forms become dotted quads and are refused like any other IP literal.
 * This is a check on the name only: Relay can't see what the name resolves to, so it doesn't
 * by itself stop a public name that resolves to a private address.
 */
export function checkDestination(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only HTTPS URLs are allowed." };
  if (url.username || url.password) return { ok: false, reason: "URLs with credentials in them are not allowed." };
  if (url.port) return { ok: false, reason: "only the default HTTPS port is allowed." };
  const reason = hostBlockReason(url.hostname);
  if (reason) return { ok: false, reason };
  return { ok: true, url };
}

export function hostBlockReason(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (/^\[.*\]$/.test(h) || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) {
    return "Relay inspects domain names, not IP addresses.";
  }
  if (!h.includes(".")) return "Enter a full domain name, such as example.com.";
  if (/(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|localdomain)$/.test(h)) {
    return "Relay doesn't connect to local or internal names (spec 3).";
  }
  if (!/^[a-z0-9.-]+$/.test(h)) return "That domain has characters Relay doesn't accept.";
  return null;
}

export interface Fetched {
  exchange: HttpExchange;
  response: Response | null;
  text: string | null;
}

/**
 * One GET, never following redirects itself. The caller decides what a redirect means. With an
 * invocation, a body read cut off by its deadline is told apart from this request's own timeout.
 */
export async function getOnce(fetcher: Fetcher, url: string, inv?: Invocation): Promise<Fetched> {
  const started = Date.now();
  const timeoutMs = inv ? inv.timeoutMs(TIMEOUT_MS) : TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const exchange: HttpExchange = { method: "GET", url: displayUrl(url), status: null, headers: {}, ms: 0 };
  try {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal,
    });
    exchange.status = response.status;
    for (const name of KEPT_HEADERS) {
      const value = response.headers.get(name);
      if (value) exchange.headers[name] = name === "location" ? displayLocation(value, url) : headerView(name, value);
    }
    let text: string | null = null;
    if (response.status < 300 || response.status >= 400) {
      const body = await readBounded(response, MAX_DISCOVERY_BYTES, { upstream: signal, deadline: inv?.signal });
      if (!body.ok) {
        // An oversized or unreadable body is a failed fetch, never a partial document.
        exchange.error = body.error.message;
        exchange.outcome = body.error.kind;
        if (body.error.kind === "deadline") inv?.curtail("deadline");
        exchange.ms = Date.now() - started;
        return { exchange, response: null, text: null };
      }
      text = body.text;
      // Error pages are free-form upstream text; the status says what Relay needs.
      exchange.body = response.status >= 400 ? `[not shown: HTTP ${response.status} response body]` : showBody(text);
    } else {
      cancelBody(response.body);
    }
    exchange.ms = Date.now() - started;
    return { exchange, response, text };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = fetchErrorText(err, timeoutMs);
    exchange.outcome = outcomeOf(err);
    return { exchange, response: null, text: null };
  }
}

/** A Location header as shown in a trace: resolved against the request and cleaned like any URL. */
function displayLocation(value: string, base: string): string {
  try {
    return displayUrl(new URL(value, base).href);
  } catch {
    return "[unparseable URL]";
  }
}

/** Relay-written text for a failed fetch. Runtime error messages are not passed through. */
export function fetchErrorText(err: unknown, timeoutMs: number): string {
  if (isLimitError(err)) return err.message;
  if (err instanceof Error && err.name === "TimeoutError") return `Timed out after ${timeoutMs / 1000}s`;
  if (err instanceof Error && err.name === "AbortError") return "The request was cancelled.";
  return "Network error";
}

/**
 * A discovery body as the trace shows it. JSON within the depth limit is redacted structurally and
 * formatted up to a fixed size; nothing is formatted or redacted before the depth check. Anything
 * else (not JSON, or nested too deeply) is summarized, never echoed.
 */
function showBody(text: string): string {
  const parsed = parseBoundedJson(text);
  if (parsed.ok) return boundedJson(redactValue(parsed.value), Math.min(SHOWN_BODY_CHARS, MAX_SHOWN_BODY));
  return parsed.reason === "too-deep"
    ? `[not shown: JSON nested more deeply than Relay reads (${text.length} characters)]`
    : `[not shown: ${text.length} characters that aren't JSON]`;
}

export function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  const parsed = parseBoundedJson(text);
  if (!parsed.ok) return null;
  const v = parsed.value;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
