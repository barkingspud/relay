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

/**
 * Why an outbound operation didn't complete. `budget` and `deadline` are this invocation's own
 * limits (planned work was cut short); `timeout` is one upstream's own time limit, an ordinary
 * upstream failure that leaves the rest of the invocation's work unaffected.
 */
export type LimitKind = "destination" | "budget" | "deadline" | "timeout" | "too-large" | "bad-body";
/** Typed outcome of one outbound request, as recorded on its trace exchange. */
export type FetchOutcome = LimitKind | "network" | "cancelled";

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

/** True for the outcomes that mean this invocation's own limits cut planned work short. */
export const isCut = (o: FetchOutcome | undefined): boolean => o === "budget" || o === "deadline";

/** The typed outcome of a thrown fetch error. Runtime messages are never used. */
export function outcomeOf(err: unknown): FetchOutcome {
  if (isLimitError(err)) return err.kind;
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  if (err instanceof Error && err.name === "AbortError") return "cancelled";
  return "network";
}

/** Cancel a body without waiting: a cancellation that never settles must not hold up the response. */
export function cancelBody(body: ReadableStream | null | undefined): void {
  if (body) body.cancel().catch(() => {});
}

export interface InvocationOptions {
  limit?: number;
  deadlineMs?: number;
  /** Lowers every upstream's own timeout (tests use short ones). Never raises them. */
  upstreamTimeoutMs?: number;
  /** True when a Cache API is present, so cache operations count. Defaults to detecting `caches.default`. */
  countCache?: boolean;
}

export class Invocation {
  readonly limit: number;
  readonly deadlineMs: number;
  readonly deadline: number;
  readonly signal: AbortSignal;
  private readonly countCache: boolean;
  private readonly upstreamTimeoutMs: number | undefined;
  used = 0;
  fetches = 0;
  cacheOps = 0;
  /** Optional cache reads and writes skipped for lack of budget or time. They omit no planned work. */
  cacheSkipped = 0;
  /** The first limit that cut planned work short, if any. */
  stoppedBy: "budget" | "deadline" | null = null;

  constructor(opts: InvocationOptions = {}) {
    this.limit = opts.limit ?? REQUEST_LIMIT;
    this.deadlineMs = opts.deadlineMs ?? DEADLINE_MS;
    this.deadline = Date.now() + this.deadlineMs;
    this.signal = AbortSignal.timeout(this.deadlineMs);
    this.countCache = opts.countCache ?? !!(globalThis as unknown as { caches?: { default?: unknown } }).caches?.default;
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs;
  }

  /** One upstream's own timeout: its default, or lower when the invocation sets a lower one. */
  timeoutMs(defaultMs: number): number {
    return this.upstreamTimeoutMs === undefined ? defaultMs : Math.min(defaultMs, this.upstreamTimeoutMs);
  }

  /** Record that planned work was skipped because of this invocation's limits. */
  curtail(kind: "budget" | "deadline"): void {
    this.stoppedBy ??= kind;
  }

  /** The limit that would refuse new work now, or null. */
  exhausted(reserveExtra = 0): "budget" | "deadline" | null {
    if (this.expired()) return "deadline";
    if (this.used + reserveExtra >= this.limit) return "budget";
    return null;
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

  /**
   * Reserve a Cache API operation. False means skip it (no cache present counts as a free miss).
   * Cache operations are optional, so a refusal is counted in `cacheSkipped` and doesn't mark
   * planned work as cut short.
   */
  cacheOp(): boolean {
    if (!this.countCache) return true;
    if (this.expired() || this.used >= this.limit) {
      this.cacheSkipped++;
      return false;
    }
    this.used++;
    this.cacheOps++;
    return true;
  }

  /**
   * Wait for an operation that can't be cancelled (the Cache API takes no signal) no longer than
   * the time this invocation has left. A late result is ignored and a late rejection is absorbed;
   * the operation itself may still finish in the background.
   */
  async within<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean }> {
    const settled = p.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, timedOut: false }),
    );
    const ms = this.remainingMs();
    if (ms <= 0 || this.signal.aborted) return { ok: false, timedOut: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ ok: false; timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    });
    try {
      const result = await Promise.race([settled, late]);
      // Timers can fire late, so a value that won the race after the deadline is still too late.
      return result.ok && this.expired() ? { ok: false, timedOut: true } : result;
    } finally {
      clearTimeout(timer);
    }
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

  /**
   * The counters so far. Completion is decided by planned work only: `stoppedBy` is set when a
   * limit refused or cut short planned work, never merely because time ran out afterwards or an
   * optional cache operation was skipped.
   */
  coverage(): Coverage {
    return {
      complete: this.stoppedBy === null,
      stoppedBy: this.stoppedBy,
      requestLimit: this.limit,
      requestsUsed: this.used,
      cacheOpsSkipped: this.cacheSkipped,
      deadlineMs: this.deadlineMs,
    };
  }
}

/**
 * How much of the planned work an API response covers. `complete` means every planned operation
 * ran within this invocation's limits; it doesn't mean every upstream answered well (a store that
 * fails or times out on its own is reported on its own result). Skipped optional cache operations
 * are counted in `cacheOpsSkipped` and don't make a response incomplete.
 */
export interface Coverage {
  complete: boolean;
  stoppedBy: "budget" | "deadline" | null;
  requestLimit: number;
  requestsUsed: number;
  cacheOpsSkipped: number;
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

/** Signals that stop a body read: the upstream's own timeout, and the invocation deadline. */
export interface ReadSignals {
  upstream?: AbortSignal;
  deadline?: AbortSignal;
}

/**
 * Read a response body as text, counting bytes as they arrive and stopping at `maxBytes`.
 * A declared Content-Length over the cap is refused before reading; the count itself never trusts it.
 * On refusal or a stop signal the stream is cancelled (without waiting for the cancellation), and no
 * partial text is returned. A bare signal is treated as the invocation deadline.
 *
 * `done`, when given, is called with each chunk's newly decoded text only (never the text so far, so
 * an incremental consumer does work in proportion to what arrives). When it returns true the reader
 * stops there and cancels the rest of the stream (without waiting for the cancellation): a stream
 * whose answer is complete isn't read to its end. The byte cap and signals apply until then.
 */
export async function readBounded(res: Response, maxBytes: number, signals?: AbortSignal | ReadSignals, done?: (chunk: string) => boolean): Promise<BodyResult> {
  const { upstream, deadline } = signals instanceof AbortSignal ? { upstream: undefined, deadline: signals } : (signals ?? {});
  const tooLarge = () => new LimitError("too-large", `The response is larger than ${formatBytes(maxBytes)}, so Relay stopped reading it.`);
  const stopped = () =>
    deadline?.aborted
      ? new LimitError("deadline", "Relay stopped: this request's time budget ran out while a response was being read.")
      : new LimitError("timeout", "The response took too long to arrive, so Relay stopped reading it.");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelBody(res.body);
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
  const stops = [upstream, deadline].filter((s): s is AbortSignal => !!s);
  if (stops.some((s) => s.aborted)) onAbort();
  for (const s of stops) s.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const read = reader.read();
      read.catch(() => {}); // a read left pending by an abort must not surface as unhandled
      const step = await Promise.race([read, aborted]);
      if (step === "aborted") {
        reader.cancel().catch(() => {});
        return { ok: false, error: stopped() };
      }
      if (step.done) break;
      const chunk = step.value instanceof Uint8Array ? step.value : new TextEncoder().encode(String(step.value));
      if (bytes + chunk.byteLength > maxBytes) {
        reader.cancel().catch(() => {});
        return { ok: false, error: tooLarge() };
      }
      bytes += chunk.byteLength;
      const decoded = decoder.decode(chunk, { stream: true });
      text += decoded;
      if (decoded && done?.(decoded)) {
        reader.cancel().catch(() => {});
        return { ok: true, text, bytes };
      }
    }
    const tail = decoder.decode();
    text += tail;
    if (tail) done?.(tail);
    return { ok: true, text, bytes };
  } catch {
    reader.cancel().catch(() => {});
    // A stream errored by a stop signal is that stop, not a bad body.
    if (stops.some((s) => s.aborted)) return { ok: false, error: stopped() };
    return { ok: false, error: new LimitError("bad-body", "The response body couldn't be read.") };
  } finally {
    for (const s of stops) s.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* a read still pending after a stop */
    }
  }
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${n / (1024 * 1024)} MiB` : `${n / 1024} KiB`;
}

// ---------- Bounded JSON ----------

/** Deepest nesting Relay accepts in any parsed upstream JSON. */
export const MAX_JSON_DEPTH = 64;

/**
 * Parse JSON and refuse anything nested deeper than `maxDepth`. The nesting of the text is checked
 * first, in one pass without recursion, so over-deep input is refused before it is parsed at all.
 */
export function parseBoundedJson(text: string, maxDepth = MAX_JSON_DEPTH): { ok: true; value: unknown } | { ok: false; reason: "invalid" | "too-deep" } {
  if (!textDepthWithin(text, maxDepth)) return { ok: false, reason: "too-deep" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  return depthWithin(value, maxDepth) ? { ok: true, value } : { ok: false, reason: "too-deep" };
}

/** Bracket nesting of JSON text, ignoring brackets inside strings. Linear, no recursion. */
export function textDepthWithin(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++; // backslash: skip the escaped character
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) {
      if (++depth > maxDepth) return false;
    } else if (c === 125 || c === 93) depth--;
  }
  return true;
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
