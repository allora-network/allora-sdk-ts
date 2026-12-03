/** Gateway path segment (not a Cosmos chain id). */
export enum ChainSlug {
  TESTNET = "testnet",
  MAINNET = "mainnet",
  OFFCHAIN = "offchain",
}

/**
 * @deprecated Cosmos chain ids used historically by RPC/worker code — not Forge
 * gateway paths. The gateway client uses `ChainSlug`.
 */
export enum ChainID {
  TESTNET = "allora-testnet-1",
  MAINNET = "allora-mainnet-1",
}

export interface AlloraAPIClientConfig {
  /** Required Forge secret key (`forge_sk_…`). */
  apiKey: string;
  /** Gateway network path segment. Defaults to mainnet. */
  chainSlug?: ChainSlug;
  /**
   * Forge API Gateway origin override. Must be `https://` (or `http://`
   * for localhost / 127.0.0.1 / [::1]) and must not include credentials,
   * query parameters, or fragments. When omitted, `ALLORA_API_BASE_URL` is
   * read if present, else the public gateway default.
   */
  baseAPIUrl?: string;
  /**
   * Optional call deadline in milliseconds.
   * Must be a finite number in `(0, 2^31 - 1]`.
   * Without `backoff` it bounds the single HTTP request. With `backoff` it
   * is the total budget for all attempts and waits (Go `http.Client.Timeout`).
   */
  timeoutMs?: number;
  /**
   * Opt-in retries with exponential backoff (Go `WithBackoff` /
   * `WithDefaultBackoff`). Off when omitted. `true` uses
   * {@link DEFAULT_BACKOFF}; an object overrides individual fields.
   *
   * Retries idempotent requests (every client call is a GET) on HTTP 408,
   * 429 and 5xx, and on transient network errors, up to 5 attempts in
   * total. Never retries 401, 402, 404 or other 4xx. A valid server
   * `Retry-After` header (else the body's `retry_after`, including literal
   * `0`) replaces the computed delay, is jittered, and may exceed
   * `maxDelayMs`. With `timeoutMs`, a wait that would end at or past the
   * budget is not started. Caller abort stops retrying at once. When
   * retrying stops, the call rejects with the same error it would have
   * without retries.
   */
  backoff?: BackoffOptions | true;
}

/** Retry tuning; field names mirror Go `WithBackoff(baseDelay, maxDelay, jitter)`. */
export interface BackoffOptions {
  /** First retry delay in ms; doubles each retry. `<= 0` → default (1000). */
  baseDelayMs?: number;
  /** Cap on the computed delay in ms (not on server `Retry-After`). `<= 0` → default (30000). */
  maxDelayMs?: number;
  /**
   * Jitter fraction. Values below `0` are clamped to `0`; each delay is
   * multiplied by `max(0, 1 + u * jitter)` for uniform `u` in `[-1, 1)`
   * (values `>= 1` floor the multiplier at `0`), and computed delays are
   * capped at `maxDelayMs` after jitter. Default `0.1`; `0` disables.
   */
  jitter?: number;
}

/** Go `WithDefaultBackoff()` values. Attempts are fixed at 5, as in Go. */
export const DEFAULT_BACKOFF: Readonly<Required<BackoffOptions>> =
  Object.freeze({
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitter: 0.1,
  });

/**
 * Per-call options (cancellation is request-scoped, not client-scoped).
 *
 * Abort contract (fetch-style):
 * - Caller cancellation via `AbortController.abort()` rejects with
 *   `AbortError` / `DOMException`, or with the caller's abort reason if one
 *   was supplied.
 * - Client `timeoutMs` deadline rejects with {@link TimeoutError} (an
 *   `AlloraAPIError` subclass), not a bare abort.
 */
export interface AlloraRequestOptions {
  /** AbortSignal to cancel this request only. */
  signal?: AbortSignal;
}

/** One label entry in a network-inference bundle (gateway wire). */
export interface LabeledValue {
  label_name: string;
  value: string;
}

/** One worker's labeled values — inferer or forecaster (gateway wire). */
export interface WorkerInference {
  worker: string;
  values: LabeledValue[];
}

/**
 * Flat Forge gateway inference payload — public SDK type = wire JSON.
 * Prefer `network_inference_normalized` for human-readable values.
 */
export interface NetworkInference {
  network?: string;
  topic_id: number;
  combined_value?: LabeledValue[];
  naive_value?: LabeledValue[];
  label_names?: string[];
  nonce?: number;
  extra_data?: string;
  timestamp_ms?: number;
  consensus_time?: string;
  height_tx?: number;
  outlier_resistant?: boolean;
  inference_block_height?: string;
  inferer_values?: WorkerInference[];
  forecaster_values?: WorkerInference[];
  cached_at?: string;
  next_prediction_expected_at?: string;
  is_stale?: boolean;
  seconds_late?: number | null;
  network_inference?: string;
  network_inference_normalized?: string;
  token_decimals?: number;
  /** Gateway Unix-seconds timestamp. */
  timestamp?: number;
  confidence_interval_percentiles?: string[];
  confidence_interval_percentiles_normalized?: string[];
  confidence_interval_values?: string[];
  confidence_interval_values_normalized?: string[];
}

/**
 * Pure Forge gateway catalog topic — public SDK type = wire JSON.
 * Fields beyond `id` are whatever the gateway returned (not invented).
 * Does not include SDK-only attachments.
 */
export interface Topic {
  id: number;
  creator?: string;
  metadata?: string;
  loss_method?: string;
  epoch_last_ended?: number;
  epoch_length?: number;
  ground_truth_lag?: number;
  worker_submission_window?: number;
  created_at?: string | null;
}

/** Gateway topics list envelope. */
export interface TopicsResponse {
  network?: string;
  count?: number;
  cached_at?: string;
  topics: Topic[];
}

/**
 * Options for {@link AlloraAPIClient.getHistoricalInferences}. `limit` and
 * `cursor` map 1:1 onto the gateway query parameters of the same name.
 */
export interface HistoricalInferencesOptions extends AlloraRequestOptions {
  /** Page size (positive integer). Gateway default and maximum apply. */
  limit?: number;
  /**
   * Opaque page cursor: pass `pagination.next_cursor` from the previous page
   * (must be a non-empty string when provided). Omit for the newest page.
   */
  cursor?: string;
}

/** One historical inference row (gateway wire). */
export interface HistoricalInference {
  timestamp_utc: string;
  height_tx: number;
  nonce: number;
  /** Values in `metadata.label_names` order. */
  combined_value: string[];
  naive_value: string[];
}

/** Historical response metadata (gateway wire). */
export interface HistoricalInferencesMetadata {
  network: string;
  topic_id: number;
  label_names: string[];
  outlier_resistant: boolean;
}

/** Historical response pagination (gateway wire). */
export interface HistoricalInferencesPagination {
  limit: number;
  /** Cursor for the next (older) page; `null` when there are no more rows. */
  next_cursor: string | null;
  rows_returned: number;
}

/** `GET /{network}/historical/inference/{topic_id}` response body. */
export interface HistoricalInferencesResponse {
  metadata: HistoricalInferencesMetadata;
  inferences: HistoricalInference[];
  pagination: HistoricalInferencesPagination;
}

export const DefaultAPIBaseURL = "https://api.developer.allora.network";
export const FORGE_API_KEY_PREFIX = "forge_sk_";
export const MAX_API_RESPONSE_BYTES = 32 << 20; // 32 MiB
