/**
 * Opt-in retry with exponential backoff for the API client.
 *
 * Mirrors the Go SDK's `BackoffTransport` (allora-sdk-go `http_backoff.go`):
 * same defaults, same retryable statuses, same delay formula, same handling
 * of a server-requested `Retry-After`.
 */
import { ConfigError, TimeoutError } from "./errors";
import { parseRetryAfterMs } from "./gateway";

export { parseRetryAfterMs };
import { BackoffOptions, DEFAULT_BACKOFF } from "./types";

/** Attempts per call, including the first. Fixed, as in Go (not exposed). */
export const BACKOFF_MAX_ATTEMPTS = 5;

/** `setTimeout` delay ceiling (2^31 - 1 ms); longer waits are chunked. */
const MAX_TIMER_MS = 2_147_483_647;

export interface ResolvedBackoff {
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: number;
  maxAttempts: number;
}

/**
 * Resolve the client `backoff` option. `undefined` / `false` → retries off.
 * As in Go, a delay `<= 0` falls back to the default and a negative jitter
 * becomes 0. Non-numeric values are a {@link ConfigError}.
 */
export function resolveBackoff(
  opt: BackoffOptions | boolean | undefined,
): ResolvedBackoff | undefined {
  if (opt === undefined || opt === false) {
    return undefined;
  }
  const o: BackoffOptions = opt === true ? {} : opt;
  if (o === null || typeof o !== "object" || Array.isArray(o)) {
    throw new ConfigError("backoff must be true or a BackoffOptions object");
  }
  const num = (name: keyof BackoffOptions): number | undefined => {
    const v = o[name];
    if (v === undefined) {
      return undefined;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new ConfigError(
        `backoff.${name} must be a finite number (got ${JSON.stringify(v)})`,
      );
    }
    return v;
  };
  const base = num("baseDelayMs");
  const max = num("maxDelayMs");
  const jitter = num("jitter");
  return {
    baseDelayMs:
      base === undefined || base <= 0 ? DEFAULT_BACKOFF.baseDelayMs : base,
    maxDelayMs:
      max === undefined || max <= 0 ? DEFAULT_BACKOFF.maxDelayMs : max,
    jitter: jitter === undefined ? DEFAULT_BACKOFF.jitter : Math.max(0, jitter),
    maxAttempts: BACKOFF_MAX_ATTEMPTS,
  };
}

/** Go `isIdempotent`. */
export function isIdempotent(method: string): boolean {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
    case "OPTIONS":
    case "TRACE":
      return true;
    default:
      return false;
  }
}

/** Go `isRetryableStatus`: 408, 429 and every 5xx. */
export function isRetryableStatus(code: number): boolean {
  if (code === 429 || code === 408) {
    return true;
  }
  return code >= 500 && code < 600;
}

/**
 * Node/undici equivalents of Go's `isTransient` set: ECONNREFUSED,
 * ECONNRESET, EOF / unexpected EOF (socket closed by peer), net.ErrClosed,
 * and timeouts (`net.Error.Timeout()`).
 */
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * Go `classifyTransportError` → retryable. True for a transient network
 * error (including socket-level timeouts). The client `timeoutMs` deadline
 * ({@link TimeoutError}) is the call's total budget, so it is not retried
 * (as Go's `http.Client.Timeout`). Caller aborts and anything else (DNS
 * failure, TLS error, bad URL) are not retried.
 */
export function isTransientTransportError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 5) {
    return false;
  }
  if (err instanceof TimeoutError) {
    return false;
  }
  const e = err as {
    name?: unknown;
    code?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (e.name === "AbortError") {
    return false;
  }
  if (typeof e.code === "string" && TRANSIENT_CODES.has(e.code)) {
    return true;
  }
  if (Array.isArray(e.errors)) {
    // AggregateError from multi-address connect attempts.
    if (e.errors.some((x) => isTransientTransportError(x, depth + 1))) {
      return true;
    }
  }
  return isTransientTransportError(e.cause, depth + 1);
}

/**
 * The sleep before the next attempt (Go `RoundTrip` loop body, with literal
 * `Retry-After: 0` preserved).
 *
 * - Start from `nextDelayMs` (base, doubled after each retry, capped at max).
 * - A defined non-negative finite `retryAfterMs` (including `0`) replaces it.
 * - Apply jitter: multiply by `max(0, 1 + u * jitter)`, `u` uniform in [-1, 1).
 * - Cap at `maxDelayMs`, except a server-requested delay, which is not capped.
 */
export function computeBackoffSleepMs(
  nextDelayMs: number,
  retryAfterMs: number | undefined,
  cfg: ResolvedBackoff,
  random: () => number = Math.random,
): number {
  const honorServerDelay =
    retryAfterMs !== undefined &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= 0;
  let sleep = honorServerDelay ? retryAfterMs : nextDelayMs;
  if (!Number.isFinite(sleep) || sleep <= 0) {
    return 0;
  }
  if (cfg.jitter > 0 && Number.isFinite(cfg.jitter)) {
    const jf = (random() * 2 - 1) * cfg.jitter;
    const factor = Math.max(0, 1 + jf);
    sleep = sleep * factor;
  }
  if (!Number.isFinite(sleep) || sleep <= 0) {
    return 0;
  }
  if (!honorServerDelay && sleep > cfg.maxDelayMs) {
    sleep = cfg.maxDelayMs;
  }
  return sleep;
}

/** Next exponential delay: double, capped at max (Go). */
export function nextBackoffDelayMs(
  nextDelayMs: number,
  cfg: ResolvedBackoff,
): number {
  return Math.min(nextDelayMs * 2, cfg.maxDelayMs);
}

/**
 * Wait `ms` (chunking delays above `MAX_TIMER_MS`), rejecting at once if
 * `signal` aborts (with its reason, or an `AbortError`).
 */
export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!Number.isFinite(ms)) {
    return Promise.reject(new ConfigError("sleep duration must be finite"));
  }
  const totalMs = Math.max(0, ms);
  return new Promise((resolve, reject) => {
    const abortReason = () =>
      signal?.reason ?? new DOMException("Aborted", "AbortError");
    if (signal?.aborted) {
      reject(abortReason());
      return;
    }
    let remaining = totalMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason());
    };
    const scheduleNext = () => {
      const chunk = Math.min(remaining, MAX_TIMER_MS);
      remaining -= chunk;
      timer = setTimeout(() => {
        timer = undefined;
        if (signal?.aborted) {
          cleanup();
          reject(abortReason());
          return;
        }
        if (remaining > 0) {
          scheduleNext();
          return;
        }
        cleanup();
        resolve();
      }, chunk);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    scheduleNext();
  });
}
