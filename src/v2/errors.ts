/** Base error for Forge API client failures. */
export class AlloraAPIError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlloraAPIError";
  }
}

/** Invalid constructor / request arguments. */
export class ConfigError extends AlloraAPIError {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Response body exceeded the configured byte limit. */
export class ResponseTooLargeError extends AlloraAPIError {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`response body exceeds ${limitBytes} bytes`);
    this.name = "ResponseTooLargeError";
    this.limitBytes = limitBytes;
  }
}

/**
 * Client-configured `timeoutMs` elapsed before the response finished.
 * Distinct from caller cancellation, which rejects with `AbortError` /
 * the caller's abort reason (not an `AlloraAPIError`).
 */
export class TimeoutError extends AlloraAPIError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Non-2xx HTTP response from Forge Gateway. */
export class APIError extends AlloraAPIError {
  readonly statusCode: number;
  readonly body: string;
  readonly apiMessage: string;
  /**
   * Machine-readable gateway error code (body field `code`, e.g.
   * `topic_not_found`); `undefined` when the gateway does not send one.
   */
  readonly code: string | undefined;

  constructor(statusCode: number, message = "", body = "", code?: string) {
    super(
      message
        ? `API error: status=${statusCode} message=${message}`
        : `API error: status=${statusCode}`,
    );
    this.name = "APIError";
    this.statusCode = statusCode;
    this.apiMessage = message;
    this.body = body;
    this.code = code;
  }
}

/**
 * Topic does not exist: HTTP 404 (with `code: "topic_not_found"`) from the
 * gateway, or the id is absent from the topics catalog (`getTopic`, which
 * surfaces as an `APIError` subclass with `statusCode: 404` directly from
 * the catalog scan without an extra `/inference` HTTP call).
 */
export class TopicNotFoundError extends APIError {
  readonly topicId: number;

  constructor(topicId: number, message = "", body = "", code?: string) {
    super(404, message, body, code);
    this.message = message
      ? `topic not found: ${topicId} (${message})`
      : `topic not found: ${topicId}`;
    this.name = "TopicNotFoundError";
    this.topicId = topicId;
  }
}

/** HTTP 402: the API key's account balance is too low for this route. */
export class InsufficientBalanceError extends APIError {
  constructor(message = "", body = "", code?: string) {
    super(402, message, body, code);
    this.name = "InsufficientBalanceError";
  }
}

/** HTTP 429: rate limited. */
export class RateLimitError extends APIError {
  /**
   * Seconds to wait: the `Retry-After` header, else the body's
   * `retry_after`; `undefined` if neither is present.
   */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message = "",
    body = "",
    retryAfterSeconds?: number,
    code?: string,
  ) {
    super(429, message, body, code);
    this.name = "RateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
