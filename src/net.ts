// Fetching public discovery URLs: HTTPS only, no private addresses, nothing sent but a GET.

import { redactText } from "./redact";
import type { Fetcher, HttpExchange } from "./types";

export const USER_AGENT = "RunoutRelay/0.1 (+https://github.com/barkingspud/relay)";
const TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 512 * 1024;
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

/** One GET, never following redirects itself. The caller decides what a redirect means. */
export async function getOnce(fetcher: Fetcher, url: string): Promise<Fetched> {
  const started = Date.now();
  const exchange: HttpExchange = { method: "GET", url, status: null, headers: {}, ms: 0 };
  try {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    exchange.status = response.status;
    for (const name of KEPT_HEADERS) {
      const value = response.headers.get(name);
      if (value) exchange.headers[name] = value;
    }
    let text: string | null = null;
    if (response.status < 300 || response.status >= 400) {
      text = await readCapped(response);
      exchange.body = shorten(redactText(prettyIfJson(text)));
    }
    exchange.ms = Date.now() - started;
    return { exchange, response, text };
  } catch (err) {
    exchange.ms = Date.now() - started;
    exchange.error = err instanceof Error && err.name === "TimeoutError" ? `Timed out after ${TIMEOUT_MS / 1000}s` : errorText(err);
    return { exchange, response: null, text: null };
  }
}

async function readCapped(response: Response): Promise<string> {
  const buf = await response.arrayBuffer();
  const bytes = buf.byteLength > MAX_BODY_BYTES ? buf.slice(0, MAX_BODY_BYTES) : buf;
  return new TextDecoder().decode(bytes);
}

function prettyIfJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function shorten(text: string): string {
  if (text.length <= SHOWN_BODY_CHARS) return text;
  return `${text.slice(0, SHOWN_BODY_CHARS)}\n… (${text.length - SHOWN_BODY_CHARS} more characters not shown)`;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

export function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
