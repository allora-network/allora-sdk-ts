import {
  AlloraAPIError,
  APIError,
  ConfigError,
  InsufficientBalanceError,
  RateLimitError,
  ResponseTooLargeError,
  TimeoutError,
  TopicNotFoundError,
} from "./errors";
import {
  computeBackoffSleepMs,
  isIdempotent,
  isRetryableStatus,
  isTransientTransportError,
  nextBackoffDelayMs,
  ResolvedBackoff,
  resolveBackoff,
  sleepWithSignal,
} from "./backoff";
import {
  assertHistoricalInferences,
  assertNetworkInference,
  assertTopic,
  parseRetryAfterMs,
} from "./gateway";
import {
  AlloraAPIClientConfig,
  AlloraRequestOptions,
  ChainSlug,
  DefaultAPIBaseURL,
  FORGE_API_KEY_PREFIX,
  HistoricalInferencesOptions,
  HistoricalInferencesResponse,
  MAX_API_RESPONSE_BYTES,
  NetworkInference,
  Topic,
} from "./types";

const VALID_NETWORKS = new Set<ChainSlug>([
  ChainSlug.TESTNET,
  ChainSlug.MAINNET,
  ChainSlug.OFFCHAIN,
]);

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Node/browser `setTimeout` delay ceiling (2^31 - 1). */
const MAX_TIMEOUT_MS = 2_147_483_647;

export class AlloraAPIClient {
  private readonly apiKey: string;
  /** Canonical origin with a trailing slash (single owner for URL joining). */
  private readonly baseAPIUrl: string;
  private readonly network: ChainSlug;
  private readonly timeoutMs: number | undefined;
  /** Retry settings; `undefined` = retries off (default). */
  private readonly backoff: ResolvedBackoff | undefined;

  constructor(config: AlloraAPIClientConfig) {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new ConfigError("AlloraAPIClient config must be an object");
    }
    if (typeof config.apiKey !== "string") {
      throw new ConfigError("ALLORA_API_KEY is required (forge_sk_…)");
    }
    const apiKey = config.apiKey.trim();
    if (!apiKey) {
      throw new ConfigError("ALLORA_API_KEY is required (forge_sk_…)");
    }
    if (!apiKey.startsWith(FORGE_API_KEY_PREFIX)) {
      throw new ConfigError(`API key must start with ${FORGE_API_KEY_PREFIX}`);
    }
    if (/[^\x21-\x7e]/.test(apiKey)) {
      throw new ConfigError("API key contains invalid or control characters");
    }

    const network = config.chainSlug ?? ChainSlug.MAINNET;
    if (!VALID_NETWORKS.has(network)) {
      throw new ConfigError(
        `unsupported network ${JSON.stringify(network)} (want testnet|mainnet|offchain)`,
      );
    }

    this.apiKey = apiKey;
    this.network = network;

    if (config.timeoutMs !== undefined) {
      if (
        typeof config.timeoutMs !== "number" ||
        !Number.isFinite(config.timeoutMs)
      ) {
        throw new ConfigError(
          `timeoutMs must be a finite number (got ${JSON.stringify(config.timeoutMs)})`,
        );
      }
      if (config.timeoutMs <= 0) {
        throw new ConfigError("timeoutMs must be > 0");
      }
      if (config.timeoutMs > MAX_TIMEOUT_MS) {
        throw new ConfigError(`timeoutMs exceeds maximum of ${MAX_TIMEOUT_MS}`);
      }
      this.timeoutMs = config.timeoutMs;
    } else {
      this.timeoutMs = undefined;
    }

    this.backoff = resolveBackoff(config.backoff);

    if (
      config.baseAPIUrl !== undefined &&
      typeof config.baseAPIUrl !== "string"
    ) {
      throw new ConfigError("baseAPIUrl must be a string");
    }
    const envBase =
      typeof process !== "undefined"
        ? process.env.ALLORA_API_BASE_URL
        : undefined;
    const rawBase = (config.baseAPIUrl || envBase || DefaultAPIBaseURL).trim();
    if (!rawBase) {
      throw new ConfigError("baseAPIUrl is empty");
    }

    let parsed: URL;
    try {
      parsed = new URL(rawBase);
    } catch {
      throw new ConfigError(`baseAPIUrl is not a valid URL: ${rawBase}`);
    }
    if (parsed.username || parsed.password) {
      throw new ConfigError("baseAPIUrl must not include credentials");
    }
    if (
      parsed.search ||
      parsed.hash ||
      rawBase.includes("?") ||
      rawBase.includes("#")
    ) {
      throw new ConfigError(
        "baseAPIUrl must not include a query string or fragment",
      );
    }
    const isLocal = LOCAL_HOSTS.has(parsed.hostname);
    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLocal)
    ) {
      throw new ConfigError(
        `baseAPIUrl must use https:// (got ${parsed.protocol}//${parsed.hostname})`,
      );
    }

    // Single canonical form with trailing slash for `new URL(path, base)`.
    this.baseAPIUrl = parsed.href.replace(/\/?$/, "/");
  }

  /**
   * Fetches catalog topics from the Forge API Gateway (wire `Topic` shape).
   * Does not attach inference.
   *
   * Rejection contract: caller `opts.signal` cancel → `AbortError` / caller
   * reason; client `timeoutMs` → {@link TimeoutError}; transport failures
   * surface as the raw fetch error.
   */
  async getAllTopics(opts?: AlloraRequestOptions): Promise<Topic[]> {
    return this.fetchTopics(opts?.signal);
  }

  /**
   * Returns one topic from the catalog (`GET /{network}/topics`). The gateway
   * has no single-topic route, so this scans the catalog list (validating
   * only the matching row). Makes one logical request (a single HTTP GET by
   * default, or up to 5 attempts when `backoff` is enabled).
   *
   * Rejection contract: invalid `topicID` → {@link ConfigError}; missing
   * catalog id → {@link TopicNotFoundError} (`APIError` subclass with
   * `statusCode: 404`); present entry with a non-numeric `id` or malformed
   * envelope/row → {@link AlloraAPIError}; non-200 HTTP → {@link APIError}
   * subclasses; response exceeding 32 MiB → {@link ResponseTooLargeError};
   * caller `opts.signal` cancel → `AbortError` / caller reason; client
   * `timeoutMs` → {@link TimeoutError}; transport failures surface as the
   * raw fetch error.
   */
  async getTopic(topicID: number, opts?: AlloraRequestOptions): Promise<Topic> {
    this.requireTopicId(topicID);
    const signal = opts?.signal;
    try {
      const topic = await this.fetchTopicById(topicID, signal);
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      return topic;
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      throw err;
    }
  }

  /**
   * Fetches the latest flat gateway inference payload (`NetworkInference` wire)
   * via `GET /{network}/inference/{topic_id}`.
   *
   * Rejection contract: invalid `topicID` → {@link ConfigError}; HTTP 404 with
   * `code === "topic_not_found"` → {@link TopicNotFoundError}; other HTTP
   * errors (including 404 without `code === "topic_not_found"`) →
   * {@link APIError} subclasses; malformed payload or topic mismatch →
   * {@link AlloraAPIError}; response exceeding 32 MiB →
   * {@link ResponseTooLargeError}; caller `opts.signal` cancel → `AbortError`
   * / caller reason; client `timeoutMs` → {@link TimeoutError}; transport
   * failures surface as the raw fetch error.
   */
  async getNetworkInference(
    topicID: number,
    opts?: AlloraRequestOptions,
  ): Promise<NetworkInference> {
    return this.fetchNetworkInference(topicID, opts?.signal);
  }

  /**
   * Fetches one page of historical inferences via
   * `GET /{network}/historical/inference/{topic_id}`, newest first.
   *
   * `opts.limit` / `opts.cursor` are sent as the gateway's `limit` / `cursor`
   * query parameters. To get the next (older) page, call again with
   * `cursor: page.pagination.next_cursor`; `next_cursor` is `null` on the
   * last page.
   *
   * Requires account balance: HTTP 402 → {@link InsufficientBalanceError}.
   * Rejection contract: invalid `topicID` / `limit` / `cursor` →
   * {@link ConfigError}; HTTP 404 with `code === "topic_not_found"` →
   * {@link TopicNotFoundError}; other HTTP errors → {@link APIError}
   * subclasses; malformed payload or topic mismatch → {@link AlloraAPIError};
   * response exceeding 32 MiB → {@link ResponseTooLargeError}; caller
   * `opts.signal` cancel → `AbortError` / caller reason; client `timeoutMs` →
   * {@link TimeoutError}; transport failures surface as the raw fetch error.
   */
  async getHistoricalInferences(
    topicID: number,
    opts?: HistoricalInferencesOptions,
  ): Promise<HistoricalInferencesResponse> {
    this.requireTopicId(topicID);
    const query: Record<string, string> = {};
    if (opts?.limit !== undefined) {
      if (!Number.isSafeInteger(opts.limit) || opts.limit <= 0) {
        throw new ConfigError(
          `limit must be a positive integer (got ${JSON.stringify(opts.limit)})`,
        );
      }
      query.limit = String(opts.limit);
    }
    if (opts?.cursor !== undefined) {
      if (typeof opts.cursor !== "string" || opts.cursor.trim() === "") {
        throw new ConfigError(
          `cursor must be a non-empty string (got ${JSON.stringify(opts.cursor)})`,
        );
      }
      query.cursor = opts.cursor;
    }
    const path = `${this.network}/historical/inference/${topicID}`;
    const data = await this.gatewayGet<unknown>(
      path,
      query,
      opts?.signal,
      topicID,
    );
    const page = assertHistoricalInferences(data);
    if (page.metadata.topic_id !== topicID) {
      throw new AlloraAPIError(
        `gateway historical topic_id ${page.metadata.topic_id} does not match requested ${topicID}`,
      );
    }
    return page;
  }

  /** Build a gateway URL for an endpoint (kept for back-compat). */
  getRequestUrl(endpoint: string): string {
    return this.gatewayURL(endpoint);
  }

  private requireTopicId(topicId: number): void {
    if (!Number.isSafeInteger(topicId) || topicId <= 0) {
      throw new ConfigError(
        `topicID must be a positive integer (got ${JSON.stringify(topicId)})`,
      );
    }
  }

  private parseTopicsEnvelope(data: unknown): unknown[] {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new AlloraAPIError("gateway topics response is not an object");
    }
    const topics = (data as { topics?: unknown }).topics;
    if (!Array.isArray(topics)) {
      throw new AlloraAPIError("gateway topics response missing topics array");
    }
    return topics;
  }

  private async fetchTopics(signal?: AbortSignal): Promise<Topic[]> {
    const path = `${this.network}/topics`;
    const data = await this.gatewayGet<unknown>(path, undefined, signal);
    return this.parseTopicsEnvelope(data).map(assertTopic);
  }

  /**
   * Catalog lookup for one id: skips validation of unrelated rows so a bad
   * sibling entry cannot fail a valid topic's getTopic.
   */
  private async fetchTopicById(
    topicId: number,
    signal?: AbortSignal,
  ): Promise<Topic> {
    const path = `${this.network}/topics`;
    const data = await this.gatewayGet<unknown>(path, undefined, signal);
    const rows = this.parseTopicsEnvelope(data);
    const isObjectRow = (r: unknown): r is Record<string, unknown> =>
      typeof r === "object" && r !== null && !Array.isArray(r);
    const row = rows.find((r) => isObjectRow(r) && r.id === topicId);
    if (!row) {
      // A present-but-malformed id is a wire fault, not absence.
      // Only compare string ids — String(object) can throw on hostile toString.
      if (
        rows.some(
          (r) =>
            isObjectRow(r) &&
            typeof r.id === "string" &&
            r.id === String(topicId),
        )
      ) {
        throw new AlloraAPIError(
          `gateway topic ${topicId} is present but its id is not a JSON number`,
        );
      }
      throw new TopicNotFoundError(topicId);
    }
    return assertTopic(row);
  }

  private async fetchNetworkInference(
    topicId: number,
    signal?: AbortSignal,
  ): Promise<NetworkInference> {
    this.requireTopicId(topicId);
    const path = `${this.network}/inference/${topicId}`;
    const data = await this.gatewayGet<unknown>(
      path,
      undefined,
      signal,
      topicId,
    );
    const ni = assertNetworkInference(data);
    if (ni.topic_id !== topicId) {
      throw new AlloraAPIError(
        `gateway inference topic_id ${ni.topic_id} does not match requested ${topicId}`,
      );
    }
    return ni;
  }

  private gatewayURL(path: string, query?: Record<string, string>): string {
    const u = new URL(path.replace(/^\//, ""), this.baseAPIUrl);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") {
          u.searchParams.append(k, v);
        }
      }
    }
    return u.href;
  }

  /**
   * `attemptTimeoutMs` overrides the deadline for this attempt (the time
   * left in the retry budget); the error still reports `timeoutMs`.
   */
  private composeSignal(
    requestSignal?: AbortSignal,
    attemptTimeoutMs?: number,
  ): {
    signal?: AbortSignal;
    cleanup: () => void;
    abortReason: () => unknown;
  } {
    if (!requestSignal && !this.timeoutMs) {
      return {
        signal: undefined,
        cleanup: () => undefined,
        abortReason: () => undefined,
      };
    }
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(requestSignal?.reason);
    };
    if (requestSignal) {
      if (requestSignal.aborted) {
        controller.abort(requestSignal.reason);
      } else {
        requestSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (this.timeoutMs) {
      const timeoutMs = this.timeoutMs;
      timer = setTimeout(() => {
        controller.abort(new TimeoutError(timeoutMs));
      }, attemptTimeoutMs ?? timeoutMs);
    }
    return {
      signal: controller.signal,
      abortReason: () => controller.signal.reason,
      cleanup: () => {
        if (timer) {
          clearTimeout(timer);
        }
        if (requestSignal) {
          requestSignal.removeEventListener("abort", onExternalAbort);
        }
      },
    };
  }

  /**
   * GET with optional retries (see `backoff` config). Mirrors the Go SDK's
   * BackoffTransport loop; without `backoff` it is a single attempt.
   *
   * With `timeoutMs` set, it is a total budget across attempts and backoff
   * waits (Go `http.Client.Timeout`; Python SDK): each attempt gets only the
   * time left, and a wait that would end past the deadline is not started —
   * the last error is returned instead.
   */
  private async gatewayGet<T>(
    path: string,
    query?: Record<string, string>,
    requestSignal?: AbortSignal,
    /** Set on topic-scoped routes so HTTP 404 maps to TopicNotFoundError. */
    topicId?: number,
  ): Promise<T> {
    const url = this.gatewayURL(path, query);
    const method = "GET";
    const bo = this.backoff;
    const maxAttempts = bo ? bo.maxAttempts : 1;
    let nextDelayMs = bo ? bo.baseDelayMs : 0;
    const deadline =
      bo && this.timeoutMs !== undefined
        ? Date.now() + this.timeoutMs
        : undefined;

    for (let attempt = 0; ; attempt++) {
      const r = await this.gatewayAttempt<T>(
        url,
        method,
        requestSignal,
        topicId,
        deadline === undefined ? undefined : Math.max(1, deadline - Date.now()),
      );
      if (r.kind === "ok") {
        return r.data;
      }
      if (r.kind === "fatal" || r.error instanceof TimeoutError || !bo) {
        throw r.error;
      }
      // A non-retryable status is returned as-is (Go checks this first).
      if (r.kind === "http" && !isRetryableStatus(r.error.statusCode)) {
        throw r.error;
      }
      // Caller cancelled: stop now.
      if (requestSignal?.aborted) {
        throw requestSignal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (r.kind === "transport" && !isTransientTransportError(r.error)) {
        throw r.error;
      }
      if (!isIdempotent(method)) {
        throw r.error;
      }
      // Last attempt: surface the same error as without retries.
      if (attempt + 1 >= maxAttempts) {
        throw r.error;
      }
      const retryAfterMs = r.kind === "http" ? r.retryAfterMs : undefined;
      const sleepMs = computeBackoffSleepMs(nextDelayMs, retryAfterMs, bo);
      // Total budget: never start a wait that would end at/past the deadline,
      // and recheck after waking in case a timer stall exhausted the budget.
      if (deadline !== undefined && Date.now() + sleepMs >= deadline) {
        throw r.error;
      }
      await sleepWithSignal(sleepMs, requestSignal);
      if (deadline !== undefined && Date.now() >= deadline) {
        throw r.error;
      }
      nextDelayMs = nextBackoffDelayMs(nextDelayMs, bo);
    }
  }

  /**
   * One HTTP attempt. Outcomes:
   * - `ok`: 200 with a JSON body;
   * - `http`: non-200 mapped to an SDK error, plus any server retry delay;
   * - `transport`: `fetch` itself rejected (network error, timeout, abort);
   * - `fatal`: anything after the response arrived (body read, size cap,
   *   bad JSON). Never retried, as in Go where the transport has already
   *   returned the response.
   */
  private async gatewayAttempt<T>(
    url: string,
    method: string,
    requestSignal: AbortSignal | undefined,
    topicId: number | undefined,
    attemptTimeoutMs: number | undefined,
  ): Promise<
    | { kind: "ok"; data: T }
    | { kind: "http"; error: APIError; retryAfterMs: number | undefined }
    | { kind: "transport"; error: unknown }
    | { kind: "fatal"; error: unknown }
  > {
    const { signal, cleanup, abortReason } = this.composeSignal(
      requestSignal,
      attemptTimeoutMs,
    );
    const abortedError = () =>
      this.normalizeAbortError(
        abortReason() ?? new DOMException("Aborted", "AbortError"),
        abortReason(),
        true,
      );
    try {
      if (signal?.aborted || abortReason() instanceof TimeoutError) {
        return { kind: "fatal", error: abortedError() };
      }
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          signal,
        });
      } catch (err) {
        return {
          kind: "transport",
          error: this.normalizeAbortError(err, abortReason(), signal?.aborted),
        };
      }
      if (signal?.aborted || abortReason() instanceof TimeoutError) {
        void response.body?.cancel().catch(() => undefined);
        return { kind: "fatal", error: abortedError() };
      }

      // Do not trust content-length for size limits: under compression it is
      // the encoded size, while body chunks are decompressed. Bound memory via
      // the streaming byte counter in readBodyLimited instead.

      let bodyText: string;
      try {
        bodyText = await this.readBodyLimited(response);
      } catch (err) {
        return {
          kind: "fatal",
          error: this.normalizeAbortError(err, abortReason(), signal?.aborted),
        };
      }
      if (signal?.aborted || abortReason() instanceof TimeoutError) {
        return { kind: "fatal", error: abortedError() };
      }

      if (response.status !== 200) {
        return { kind: "http", ...this.httpError(response, bodyText, topicId) };
      }

      if (!bodyText) {
        return {
          kind: "fatal",
          error: new AlloraAPIError("gateway returned empty response body"),
        };
      }
      try {
        return { kind: "ok", data: JSON.parse(bodyText) as T };
      } catch {
        return {
          kind: "fatal",
          error: new AlloraAPIError("gateway response is not valid JSON"),
        };
      }
    } finally {
      // Keep timeout/external abort active through body read, not just headers.
      cleanup();
    }
  }

  /**
   * Map a non-200 gateway response onto the SDK error classes, and report
   * the server-requested retry delay (`Retry-After` header, else the body's
   * `retry_after` seconds).
   */
  private httpError(
    response: Response,
    body: string,
    topicId?: number,
  ): { error: APIError; retryAfterMs: number | undefined } {
    const headerMs = parseRetryAfterMs(response.headers.get("Retry-After"));
    const bodySeconds =
      headerMs === undefined ? this.bodyRetryAfterSeconds(body) : undefined;
    const retryAfterSeconds =
      headerMs !== undefined ? Math.ceil(headerMs / 1000) : bodySeconds;
    const retryAfterMs =
      headerMs !== undefined
        ? headerMs
        : bodySeconds !== undefined && Number.isFinite(bodySeconds * 1000)
          ? bodySeconds * 1000
          : undefined;
    const error = this.httpErrorClass(
      response,
      body,
      topicId,
      retryAfterSeconds,
    );
    return { error, retryAfterMs };
  }

  private bodyRetryAfterSeconds(body: string): number | undefined {
    try {
      const v: unknown = JSON.parse(body);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        const ra = (v as Record<string, unknown>).retry_after;
        if (typeof ra === "number" && Number.isFinite(ra) && ra >= 0) {
          return ra;
        }
      }
    } catch {
      // non-JSON body
    }
    return undefined;
  }

  private httpErrorClass(
    response: Response,
    body: string,
    topicId?: number,
    retryAfterSeconds?: number,
  ): APIError {
    // Gateway error body: {"error": "...", "code"?: "...", "retry_after"?: n}
    let parsed: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(body);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        parsed = v as Record<string, unknown>;
      }
    } catch {
      // non-JSON body: no message / code
    }
    const message = typeof parsed.error === "string" ? parsed.error : "";
    const code =
      typeof parsed.code === "string" && parsed.code !== ""
        ? parsed.code
        : undefined;

    switch (response.status) {
      case 402:
        return new InsufficientBalanceError(message, body, code);
      case 404:
        // Only code === "topic_not_found" on a topic-scoped route means the
        // topic is missing. Other 404s (no code, network_not_enabled,
        // invalid_network, network_not_supported, invalid_topic_id, ...)
        // stay plain APIError.
        if (topicId !== undefined && code === "topic_not_found") {
          return new TopicNotFoundError(topicId, message, body, code);
        }
        return new APIError(response.status, message, body, code);
      case 429:
        return new RateLimitError(message, body, retryAfterSeconds, code);
      default:
        return new APIError(response.status, message, body, code);
    }
  }

  private normalizeAbortError(
    err: unknown,
    signalReason?: unknown,
    aborted?: boolean,
  ): unknown {
    // Prefer the composed signal reason — some Fetch impls surface a generic
    // AbortError even when abort(TimeoutError) or a custom reason was used.
    if (signalReason instanceof TimeoutError) {
      return signalReason;
    }
    if (signalReason instanceof AlloraAPIError) {
      return signalReason;
    }
    if (aborted && signalReason !== undefined) {
      return signalReason;
    }
    if (err instanceof TimeoutError || err instanceof AlloraAPIError) {
      return err;
    }
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: string }).name === "AbortError" &&
      "cause" in err &&
      (err as { cause?: unknown }).cause instanceof TimeoutError
    ) {
      return (err as { cause: TimeoutError }).cause;
    }
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: string }).name === "TimeoutError"
    ) {
      return err;
    }
    return err;
  }

  /**
   * Read the response body incrementally, counting decompressed bytes.
   * Cancel and reject once `MAX_API_RESPONSE_BYTES` is exceeded.
   */
  private async readBodyLimited(response: Response): Promise<string> {
    if (!response.body) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > MAX_API_RESPONSE_BYTES) {
        throw new ResponseTooLargeError(MAX_API_RESPONSE_BYTES);
      }
      return text;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let cancelled = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        total += value.byteLength;
        if (total > MAX_API_RESPONSE_BYTES) {
          cancelled = true;
          await reader.cancel();
          throw new ResponseTooLargeError(MAX_API_RESPONSE_BYTES);
        }
        chunks.push(value);
      }
    } catch (err) {
      if (!cancelled) {
        try {
          await reader.cancel();
        } catch {
          // ignore secondary cancel failures
        }
      }
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // already released after cancel in some runtimes
      }
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
}
