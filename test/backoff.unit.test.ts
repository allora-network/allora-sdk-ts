import {
  AlloraAPIClient,
  AlloraAPIError,
  APIError,
  MAX_API_RESPONSE_BYTES,
  ResponseTooLargeError,
  BackoffOptions,
  ConfigError,
  DEFAULT_BACKOFF,
  InsufficientBalanceError,
  RateLimitError,
  TimeoutError,
  TopicNotFoundError,
} from "../src/v2";
import {
  BACKOFF_MAX_ATTEMPTS,
  computeBackoffSleepMs,
  isIdempotent,
  isRetryableStatus,
  isTransientTransportError,
  nextBackoffDelayMs,
  parseRetryAfterMs,
  ResolvedBackoff,
  resolveBackoff,
  sleepWithSignal,
} from "../src/v2/backoff";
import { mockGatewayTopicsResponse } from "./mockData";

const TEST_KEY = "forge_sk_test_key_123";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function cfg(over: Partial<ResolvedBackoff> = {}): ResolvedBackoff {
  return {
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitter: 0,
    maxAttempts: BACKOFF_MAX_ATTEMPTS,
    ...over,
  };
}

/** Let real I/O callbacks (response body streams) run. */
async function flushIO() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

async function advance(ms: number) {
  await flushIO();
  await jest.advanceTimersByTimeAsync(ms);
  await flushIO();
}

/** Capture the outcome so a pending rejection is never unhandled. */
function settle<T>(p: Promise<T>) {
  const box: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (value) => Object.assign(box, { done: true, value }),
    (error) => Object.assign(box, { done: true, error }),
  );
  return box;
}

describe("backoff helpers (Go http_backoff.go parity)", () => {
  it("defaults match Go WithDefaultBackoff", () => {
    expect(DEFAULT_BACKOFF).toEqual({
      baseDelayMs: 1000,
      maxDelayMs: 30000,
      jitter: 0.1,
    });
    expect(BACKOFF_MAX_ATTEMPTS).toBe(5);
    expect(resolveBackoff(true)).toEqual({
      ...DEFAULT_BACKOFF,
      maxAttempts: 5,
    });
  });

  it("resolveBackoff: off by default; Go fallbacks for <= 0 and negative jitter", () => {
    expect(resolveBackoff(undefined)).toBeUndefined();
    expect(resolveBackoff(false)).toBeUndefined();
    expect(
      resolveBackoff({ baseDelayMs: 0, maxDelayMs: -5, jitter: -1 }),
    ).toEqual({
      baseDelayMs: 1000,
      maxDelayMs: 30000,
      jitter: 0,
      maxAttempts: 5,
    });
    expect(resolveBackoff({ baseDelayMs: 200 })).toEqual({
      baseDelayMs: 200,
      maxDelayMs: 30000,
      jitter: 0.1,
      maxAttempts: 5,
    });
    expect(() =>
      resolveBackoff({ baseDelayMs: NaN } as BackoffOptions),
    ).toThrow(ConfigError);
    expect(() =>
      resolveBackoff({ jitter: "x" } as unknown as BackoffOptions),
    ).toThrow(ConfigError);
    expect(() => resolveBackoff([] as unknown as BackoffOptions)).toThrow(
      ConfigError,
    );
  });

  it("isRetryableStatus: 408, 429 and 5xx only", () => {
    for (const s of [408, 429, 500, 502, 503, 504, 599]) {
      expect(isRetryableStatus(s)).toBe(true);
    }
    for (const s of [200, 400, 401, 402, 403, 404, 409, 422, 600, 601]) {
      expect(isRetryableStatus(s)).toBe(false);
    }
  });

  it("isIdempotent matches Go", () => {
    for (const m of ["GET", "HEAD", "OPTIONS", "TRACE", "get"]) {
      expect(isIdempotent(m)).toBe(true);
    }
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isIdempotent(m)).toBe(false);
    }
  });

  it("isTransientTransportError: network codes and timeouts only", () => {
    const fetchErr = (code: string) =>
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error(code), { code }),
      });
    for (const code of [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      expect(isTransientTransportError(fetchErr(code))).toBe(true);
    }
    // Client timeoutMs is the total budget: not retried (Go client.Timeout).
    expect(isTransientTransportError(new TimeoutError(100))).toBe(false);
    expect(
      isTransientTransportError(
        Object.assign(new TypeError("fetch failed"), {
          // AggregateError shape (lib target lacks the global type).
          cause: Object.assign(new Error("aggregate"), {
            errors: [Object.assign(new Error("x"), { code: "ECONNREFUSED" })],
          }),
        }),
      ),
    ).toBe(true);
    expect(isTransientTransportError(fetchErr("ENOTFOUND"))).toBe(false);
    expect(isTransientTransportError(fetchErr("CERT_HAS_EXPIRED"))).toBe(false);
    expect(
      isTransientTransportError(new DOMException("Aborted", "AbortError")),
    ).toBe(false);
    expect(isTransientTransportError(new Error("boom"))).toBe(false);
  });

  it("delay sequence: base, doubling, capped at max", () => {
    const c = cfg({ baseDelayMs: 1000, maxDelayMs: 10000 });
    const sleeps: number[] = [];
    let next = c.baseDelayMs;
    for (let i = 0; i < 6; i++) {
      sleeps.push(computeBackoffSleepMs(next, undefined, c));
      next = nextBackoffDelayMs(next, c);
    }
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
  });

  it("first delay is capped too when base > max (Go)", () => {
    expect(
      computeBackoffSleepMs(
        5000,
        undefined,
        cfg({ baseDelayMs: 5000, maxDelayMs: 3000 }),
      ),
    ).toBe(3000);
  });

  it("jitter bounds: factor in [1 - jitter, 1 + jitter)", () => {
    const c = cfg({ jitter: 0.1 });
    expect(computeBackoffSleepMs(1000, undefined, c, () => 0)).toBeCloseTo(900);
    expect(computeBackoffSleepMs(1000, undefined, c, () => 0.5)).toBeCloseTo(
      1000,
    );
    expect(
      computeBackoffSleepMs(1000, undefined, c, () => 0.999999),
    ).toBeLessThan(1100);
    expect(
      computeBackoffSleepMs(1000, undefined, c, () => 0.999999),
    ).toBeGreaterThan(1099);
    for (let i = 0; i < 1000; i++) {
      const s = computeBackoffSleepMs(4000, undefined, c);
      expect(s).toBeGreaterThanOrEqual(3600);
      expect(s).toBeLessThan(4400);
    }
    // Jitter cannot push the exponential delay past max.
    expect(
      computeBackoffSleepMs(
        30000,
        undefined,
        cfg({ jitter: 0.1 }),
        () => 0.999999,
      ),
    ).toBe(30000);
    // Jitter >= 1 floors the factor at 0 (Go math.Max(0, 1+jf)).
    expect(
      computeBackoffSleepMs(1000, undefined, cfg({ jitter: 2 }), () => 0),
    ).toBe(0);
  });

  it("server delay replaces the computed delay (including literal 0) and is not capped", () => {
    const c = cfg({ maxDelayMs: 30000 });
    expect(computeBackoffSleepMs(1000, 60000, c)).toBe(60000);
    // Jitter still applies to the server delay (Go).
    expect(
      computeBackoffSleepMs(1000, 60000, cfg({ jitter: 0.1 }), () => 0),
    ).toBeCloseTo(54000);
    // Literal Retry-After: 0 is honored as 0ms rather than falling back.
    expect(computeBackoffSleepMs(2000, 0, c)).toBe(0);
  });

  it("guards computeBackoffSleepMs against Infinity * 0 = NaN and non-finite inputs", () => {
    const c = cfg({ jitter: 0 });
    expect(computeBackoffSleepMs(1000, Infinity, c)).toBe(1000);
    expect(computeBackoffSleepMs(Infinity, undefined, c)).toBe(0);
    expect(computeBackoffSleepMs(1000, NaN, c)).toBe(1000);
  });

  it("re-exports unified parseRetryAfterMs for HTTP-dates and rejects V8 quirks", () => {
    const now = Date.UTC(2026, 11, 2, 18, 0, 0);
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("Wed, 02 Dec 2026 18:00:02 GMT", now)).toBe(2000);
    expect(parseRetryAfterMs("1.5", now)).toBeUndefined();
    expect(parseRetryAfterMs("9".repeat(400), now)).toBeUndefined();
  });
});

describe("AlloraAPIClient retries", () => {
  let mockFetch: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "queueMicrotask", "setImmediate"],
    });
    mockFetch = jest.fn();
    global.fetch = mockFetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.resetAllMocks();
  });

  const makeClient = (
    backoff?: BackoffOptions | true,
    extra: { timeoutMs?: number } = {},
  ) =>
    new AlloraAPIClient({
      apiKey: TEST_KEY,
      baseAPIUrl: "https://gateway.test",
      backoff,
      ...extra,
    });

  it("is off by default: one attempt on 503", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    const r = settle(makeClient().getAllTopics());
    await advance(60000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(APIError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("follows the delay sequence and stops after max attempts with the typed error", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await flushIO();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const delays = [1000, 2000, 4000, 8000];
    for (let i = 0; i < delays.length; i++) {
      await advance(delays[i] - 1);
      expect(mockFetch).toHaveBeenCalledTimes(i + 1);
      await advance(1);
      expect(mockFetch).toHaveBeenCalledTimes(i + 2);
    }
    await advance(0);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(APIError);
    expect((r.error as APIError).statusCode).toBe(503);
    expect(mockFetch).toHaveBeenCalledTimes(BACKOFF_MAX_ATTEMPTS);
    await advance(120000);
    expect(mockFetch).toHaveBeenCalledTimes(BACKOFF_MAX_ATTEMPTS);
  });

  it("returns the result once a retry succeeds", async () => {
    mockFetch
      .mockImplementationOnce(async () => jsonResponse({ error: "x" }, 502))
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(1000);
    expect(r.done).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.value).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("applies default jitter (Math.random) to the delay", async () => {
    jest.spyOn(Math, "random").mockReturnValue(0); // factor 0.9
    mockFetch
      .mockImplementationOnce(async () => jsonResponse({ error: "x" }, 500))
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient(true).getAllTopics());
    await advance(899);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
  });

  it("honors Retry-After header beyond maxDelayMs", async () => {
    mockFetch
      .mockImplementationOnce(async () =>
        jsonResponse({ error: "slow down" }, 429, { "Retry-After": "45" }),
      )
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(44999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it("prefers the Retry-After header over body retry_after", async () => {
    mockFetch
      .mockImplementationOnce(async () =>
        jsonResponse({ error: "x", retry_after: 20 }, 503, {
          "Retry-After": "3",
        }),
      )
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(3000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
  });

  it("falls back to body retry_after when no header", async () => {
    mockFetch
      .mockImplementationOnce(async () =>
        jsonResponse({ error: "x", code: "rate_limited", retry_after: 7 }, 429),
      )
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(6999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
  });

  it("final 429 after max attempts is a RateLimitError", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "x" }, 429, { "Retry-After": "1" }),
    );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(10000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(RateLimitError);
    expect((r.error as RateLimitError).retryAfterSeconds).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    [401, APIError, undefined],
    [402, InsufficientBalanceError, undefined],
    [404, APIError, undefined],
    [404, TopicNotFoundError, "topic_not_found"],
    [400, APIError, undefined],
  ])("never retries %i", async (status, cls, code) => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(code ? { error: "no", code } : { error: "no" }, status),
    );
    const r = settle(makeClient(true).getNetworkInference(72));
    await advance(120000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(cls);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("never retries status 600", async () => {
    mockFetch.mockImplementation(
      async () =>
        ({
          status: 600,
          headers: new Headers(),
          body: null,
          text: async () => JSON.stringify({ error: "weird" }),
        }) as unknown as Response,
    );
    const r = settle(makeClient(true).getAllTopics());
    await advance(120000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(APIError);
    expect((r.error as APIError).statusCode).toBe(600);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("abort during backoff stops retrying immediately", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    const ac = new AbortController();
    const r = settle(
      makeClient({ jitter: 0 }).getAllTopics({ signal: ac.signal }),
    );
    await advance(500);
    expect(r.done).toBe(false);
    ac.abort();
    await flushIO();
    expect(r.done).toBe(true);
    expect((r.error as Error).name).toBe("AbortError");
    await advance(120000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("abort with a reason rejects with that reason", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    const ac = new AbortController();
    const reason = new Error("stop");
    const r = settle(
      makeClient({ jitter: 0 }).getAllTopics({ signal: ac.signal }),
    );
    await advance(10);
    ac.abort(reason);
    await flushIO();
    expect(r.error).toBe(reason);
  });

  it("retries transient transport errors", async () => {
    mockFetch
      .mockImplementationOnce(async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        });
      })
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(1000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.error).toBeUndefined();
  });

  it("does not retry non-transient transport errors (raw error surfaces)", async () => {
    const dns = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("nx"), { code: "ENOTFOUND" }),
    });
    mockFetch.mockImplementation(async () => {
      throw dns;
    });
    const r = settle(makeClient(true).getAllTopics());
    await advance(120000);
    expect(r.error).toBe(dns);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("honors literal Retry-After: 0 without falling back to body retry_after or exponential backoff", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "x", retry_after: 4 }, 429, {
        "Retry-After": "0",
      }),
    );
    const r = settle(
      makeClient({ baseDelayMs: 5000, jitter: 0 }).getAllTopics(),
    );
    for (let i = 0; i < 4; i++) {
      await advance(1);
    }
    expect(r.done).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(r.error).toBeInstanceOf(RateLimitError);
    expect((r.error as RateLimitError).retryAfterSeconds).toBe(0);
  });

  it("uses unified millisecond Retry-After for sleep and rounded-up seconds for RateLimitError", async () => {
    jest.setSystemTime(Date.UTC(2026, 11, 2, 18, 0, 0, 400));
    mockFetch
      .mockImplementationOnce(async () =>
        jsonResponse({ error: "x" }, 429, {
          "Retry-After": "Wed, 02 Dec 2026 18:00:02 GMT",
        }),
      )
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getAllTopics());
    await advance(1599);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(true);
    expect(r.error).toBeUndefined();

    mockFetch.mockReset();
    jest.setSystemTime(Date.UTC(2026, 11, 2, 18, 0, 0, 400));
    mockFetch.mockImplementationOnce(async () =>
      jsonResponse({ error: "x" }, 429, {
        "Retry-After": "Wed, 02 Dec 2026 18:00:02 GMT",
      }),
    );
    const r2 = settle(
      makeClient({ jitter: 0 }, { timeoutMs: 1000 }).getAllTopics(),
    );
    await advance(0);
    expect(r2.done).toBe(true);
    expect(r2.error).toBeInstanceOf(RateLimitError);
    expect((r2.error as RateLimitError).retryAfterSeconds).toBe(2);
  });

  const hangUntilAborted = (_url: string, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      );
    });

  it("timeoutMs is a total budget: no wait that would end past it", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "slow" }, 429, { "Retry-After": "60" }),
    );
    const r = settle(
      makeClient({ jitter: 0 }, { timeoutMs: 5000 }).getAllTopics(),
    );
    await advance(0);
    // A 60 s Retry-After does not fit in the 5 s budget: return at once.
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(RateLimitError);
    expect((r.error as RateLimitError).retryAfterSeconds).toBe(60);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("timeoutMs budget allows retries that fit, then stops", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    // Waits 1000 + 2000 fit in 4000; the next (4000) would not.
    const r = settle(
      makeClient({ jitter: 0 }, { timeoutMs: 4000 }).getAllTopics(),
    );
    await advance(1000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await advance(2000);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(APIError);
    await advance(60000);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("each attempt only gets the time left in the budget", async () => {
    mockFetch
      .mockImplementationOnce(async () => jsonResponse({ error: "x" }, 503))
      .mockImplementationOnce(hangUntilAborted);
    const r = settle(
      makeClient({ jitter: 0 }, { timeoutMs: 1500 }).getAllTopics(),
    );
    await advance(1000); // backoff, then attempt 2 starts with 500 ms left
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(r.done).toBe(false);
    await advance(500);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(TimeoutError);
    expect((r.error as TimeoutError).timeoutMs).toBe(1500);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("timeoutMs stops immediately when sleep ends right on the deadline boundary", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    const r = settle(
      makeClient(
        { baseDelayMs: 1000, jitter: 0 },
        { timeoutMs: 1000 },
      ).getAllTopics(),
    );
    await advance(0);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(APIError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("timeoutMs rechecks deadline after sleep so a stalled timer does not fire past budget", async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse({ error: "down" }, 503),
    );
    let now = 1000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const r = settle(
        makeClient(
          { baseDelayMs: 500, jitter: 0 },
          { timeoutMs: 2000 },
        ).getAllTopics(),
      );
      await flushIO();
      // Simulate clock advancing past deadline during the 500ms sleep.
      now = 3500;
      await advance(500);
      expect(r.done).toBe(true);
      expect(r.error).toBeInstanceOf(APIError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("a timeoutMs expiry is not retried", async () => {
    mockFetch.mockImplementation(hangUntilAborted);
    const r = settle(
      makeClient({ jitter: 0 }, { timeoutMs: 500 }).getAllTopics(),
    );
    await advance(500);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(TimeoutError);
    await advance(60000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry fatal errors after the response (bad JSON)", async () => {
    mockFetch.mockImplementation(
      async () => new Response("not json", { status: 200 }),
    );
    const r = settle(makeClient(true).getAllTopics());
    await advance(120000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(AlloraAPIError);
    expect(r.error).not.toBeInstanceOf(APIError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry ResponseTooLargeError", async () => {
    const chunk = new Uint8Array(1024);
    let remaining = MAX_API_RESPONSE_BYTES + chunk.byteLength;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const size = Math.min(chunk.byteLength, remaining);
        remaining -= size;
        controller.enqueue(chunk.subarray(0, size));
      },
    });
    mockFetch.mockImplementation(
      async () => new Response(body, { status: 200 }),
    );
    const r = settle(makeClient(true).getAllTopics());
    await advance(120000);
    expect(r.done).toBe(true);
    expect(r.error).toBeInstanceOf(ResponseTooLargeError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("retries getTopic when backoff is enabled", async () => {
    mockFetch
      .mockImplementationOnce(async () => jsonResponse({ error: "down" }, 503))
      .mockImplementationOnce(async () =>
        jsonResponse(mockGatewayTopicsResponse),
      );
    const r = settle(makeClient({ jitter: 0 }).getTopic(72));
    await advance(1000);
    expect(r.done).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.value?.id).toBe(72);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("chunks waits exceeding MAX_TIMER_MS instead of truncating", async () => {
    const MAX_TIMER_MS = 2_147_483_647;
    const p = settle(sleepWithSignal(MAX_TIMER_MS + 5000));
    await jest.advanceTimersByTimeAsync(MAX_TIMER_MS);
    expect(p.done).toBe(false);
    await jest.advanceTimersByTimeAsync(4999);
    expect(p.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(p.done).toBe(true);
    expect(p.error).toBeUndefined();
  });

  it("removes abort listener explicitly on abort and rejects non-finite waits", async () => {
    await expect(sleepWithSignal(NaN)).rejects.toBeInstanceOf(ConfigError);
    await expect(sleepWithSignal(Infinity)).rejects.toBeInstanceOf(ConfigError);

    let listener: (() => void) | undefined;
    const fakeSignal = {
      aborted: false,
      reason: new Error("stop"),
      addEventListener: jest.fn((_ev: string, fn: () => void) => {
        listener = fn;
      }),
      removeEventListener: jest.fn(),
    } as unknown as AbortSignal;
    const p = settle(sleepWithSignal(1000, fakeSignal));
    (fakeSignal as { aborted: boolean }).aborted = true;
    listener?.();
    await flushIO();
    expect(p.done).toBe(true);
    expect(p.error).toEqual(new Error("stop"));
    expect(fakeSignal.removeEventListener).toHaveBeenCalledWith(
      "abort",
      listener,
    );
  });

  it("rejects bad backoff config in the constructor", () => {
    expect(() =>
      makeClient({ maxDelayMs: Infinity } as BackoffOptions),
    ).toThrow(ConfigError);
    expect(() => makeClient([] as unknown as BackoffOptions)).toThrow(
      ConfigError,
    );
  });

  it("same-turn timeout race throws TimeoutError instead of a racing 503", async () => {
    jest.useRealTimers();
    // Fixed-clock same-turn race: composeSignal and fetch both schedule 20ms timers
    // in the same event-loop turn while Date.now() does not advance past deadline.
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1000);
    try {
      mockFetch.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(jsonResponse({ error: "down" }, 503)), 20);
          }),
      );
      const err = await makeClient(
        { baseDelayMs: 20, jitter: 0 },
        { timeoutMs: 20 },
      )
        .getAllTopics()
        .catch((e) => e);
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).timeoutMs).toBe(20);
    } finally {
      nowSpy.mockRestore();
    }

    // Real-timer race across retry + deadline boundary.
    for (let i = 0; i < 5; i++) {
      let attempt = 0;
      mockFetch.mockImplementation(() => {
        attempt++;
        if (attempt === 1) {
          return Promise.resolve(jsonResponse({ error: "down" }, 503));
        }
        return new Promise((resolve) => {
          setTimeout(() => resolve(jsonResponse({ error: "down" }, 503)), 20);
        });
      });
      const err = await makeClient(
        { baseDelayMs: 20, jitter: 0 },
        { timeoutMs: 40 },
      )
        .getAllTopics()
        .catch((e) => e);
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).timeoutMs).toBe(40);
    }
  });
});
