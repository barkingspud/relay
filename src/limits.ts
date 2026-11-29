// Limits for one public request (one Worker invocation): which destinations Relay may contact,
// how many outbound operations it may start, how long it may keep working, and how many bytes
// it will read from any one response. Every outbound fetch goes through `Invocation.fetcher`.

import { checkDestination } from "./net";
import type { Fetcher } from "./types";

/** Application cap on outbound operations per invocation: fetch attempts plus Cache API reads and writes. */
export const REQUEST_LIMIT = 46;
/** Wall-clock budget for one invocation's outbound work. */
export const DEADLINE_MS = 20_000;
/** Stores (or sample domains) worked on at the same time. Each store's own requests run one after another. */
export const STORE_CONCURRENCY = 4;

export type LimitKind = "destination" | "budget" | "deadline" | "too-large" | "bad-body";

/** A typed refusal. Its message is written by Relay, never copied from upstream, so it is safe to show. */
export class LimitError extends Error {
  constructor(
    readonly kind: LimitKind,
    message: string,
  ) {
    super(message);
    this.name = "LimitError";
  }
}

export const isLimitError = (e: unknown): e is LimitError => e instanceof LimitError;

export interface InvocationOptions {
  limit?: number;
  deadlineMs?: number;
  /** True when a Cache API is present, so cache operations count. Defaults to detecting `caches.default`. */
  countCache?: boolean;
}

export class Invocation {
  readonly limit: number;
  readonly deadlineMs: number;
  readonly deadline: number;
  readonly signal: AbortSignal;
  private readonly countCache: boolean;
  used = 0;
  fetches = 0;
  cacheOps = 0;
  /** The first limit that stopped work, if any. */
  stoppedBy: "budget" | "deadline" | null = null;

  constructor(opts: InvocationOptions = {}) {
    this.limit = opts.limit ?? REQUEST_LIMIT;
    this.deadlineMs = opts.deadlineMs ?? DEADLINE_MS;
    this.deadline = Date.now() + this.deadlineMs;
    this.signal = AbortSignal.timeout(this.deadlineMs);
    this.countCache = opts.countCache ?? !!(globalThis as unknown as { caches?: { default?: unknown } }).caches?.default;
  }

  expired(): boolean {
    return Date.now() >= this.deadline || this.signal.aborted;
  }

  remainingMs(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  /**
   * Reserve one outbound operation before starting it. Synchronous, so concurrent branches can't
   * both take the last slot. Returns null when reserved, or the limit that refused it.
   */
  reserve(kind: "fetch" | "cache"): LimitError | null {
    if (this.expired()) {
      this.stoppedBy ??= "deadline";
      return new LimitError("deadline", `Relay stopped: this request's ${Math.round(this.deadlineMs / 1000)}s time budget ran out.`);
    }
    if (this.used >= this.limit) {
      this.stoppedBy ??= "budget";
      return new LimitError("budget", `Relay stopped: this request's budget of ${this.limit} outbound operations ran out.`);
    }
    this.used++;
    if (kind === "fetch") this.fetches++;
    else this.cacheOps++;
    return null;
  }

  /** Reserve a Cache API operation. False means skip it (no cache present counts as a free miss). */
  cacheOp(): boolean {
    if (!this.countCache) return true;
    return this.reserve("cache") === null;
  }

  /**
   * Wrap a fetcher so every attempt is checked against the destination policy, reserved against
   * the budget, refused after the deadline, and cancelled when the deadline passes. A refused
   * destination is never contacted.
   */
  fetcher(base: Fetcher): Fetcher {
    return async (url, init) => {
      const dest = checkDestination(url);
      if (!dest.ok) throw new LimitError("destination", `Blocked destination: ${dest.reason}`);
      const refused = this.reserve("fetch");
      if (refused) throw refused;
      const signals = [this.signal, init.signal].filter((s): s is AbortSignal => !!s);
      try {
        return await base(dest.url.href, { ...init, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] });
      } catch (err) {
        // Cancelled by the invocation deadline, not by the request's own timeout.
        if (this.signal.aborted) {
          this.stoppedBy ??= "deadline";
          throw new LimitError("deadline", `Relay stopped: this request's ${Math.round(this.deadlineMs / 1000)}s time budget ran out.`);
        }
        throw err;
      }
    };
  }

  coverage(): Coverage {
    if (this.stoppedBy === null && this.expired()) this.stoppedBy = "deadline";
    return { complete: this.stoppedBy === null, stoppedBy: this.stoppedBy, requestLimit: this.limit, requestsUsed: this.used, deadlineMs: this.deadlineMs };
  }
}

/** How much of the planned work an API response covers. */
export interface Coverage {
  complete: boolean;
  stoppedBy: "budget" | "deadline" | null;
  requestLimit: number;
  requestsUsed: number;
  deadlineMs: number;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping input order in the result. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------- Bounded body reading ----------

export type BodyResult = { ok: true; text: string; bytes: number } | { ok: false; error: LimitError };

/**
 * Read a response body as text, counting bytes as they arrive and stopping at `maxBytes`.
 * A declared Content-Length over the cap is refused before reading; the count itself never trusts it.
 * On refusal or deadline the stream is cancelled, and no partial text is returned.
 */
export async function readBounded(res: Response, maxBytes: number, signal?: AbortSignal): Promise<BodyResult> {
  const tooLarge = () => new LimitError("too-large", `The response is larger than ${formatBytes(maxBytes)}, so Relay stopped reading it.`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancel(res.body);
    return { ok: false, error: tooLarge() };
  }
  if (!res.body) return { ok: true, text: "", bytes: 0 };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let resolveAbort: (v: "aborted") => void = () => {};
  const aborted = new Promise<"aborted">((resolve) => (resolveAbort = resolve));
  const onAbort = () => resolveAbort("aborted");
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const read = reader.read();
      read.catch(() => {}); // a read left pending by an abort must not surface as unhandled
      const step = await Promise.race([read, aborted]);
      if (step === "aborted") {
        await reader.cancel().catch(() => {});
        return { ok: false, error: new LimitError("deadline", "Relay stopped reading the response: it ran past its time limit.") };
      }
      if (step.done) break;
      const chunk = step.value instanceof Uint8Array ? step.value : new TextEncoder().encode(String(step.value));
      if (bytes + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: tooLarge() };
      }
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text, bytes };
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, error: new LimitError("bad-body", "The response body couldn't be read.") };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function cancel(body: ReadableStream | null): Promise<void> {
  if (body) await body.cancel().catch(() => {});
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${n / (1024 * 1024)} MiB` : `${n / 1024} KiB`;
}

// ---------- Bounded JSON ----------

/** Deepest nesting Relay accepts in any parsed upstream JSON. */
export const MAX_JSON_DEPTH = 64;

/** Parse JSON and refuse anything nested deeper than `maxDepth`, checked without recursion. */
export function parseBoundedJson(text: string, maxDepth = MAX_JSON_DEPTH): { ok: true; value: unknown } | { ok: false } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  return depthWithin(value, maxDepth) ? { ok: true, value } : { ok: false };
}

export function depthWithin(value: unknown, maxDepth: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (!v || typeof v !== "object") continue;
    if (d >= maxDepth) return false;
    for (const child of Array.isArray(v) ? v : Object.values(v)) if (child && typeof child === "object") stack.push([child, d + 1]);
  }
  return true;
}
