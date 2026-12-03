# Allora SDK

TypeScript client for the Allora API gateway (`https://api.developer.allora.network`): topics, latest inferences and historical inferences.

Published as [`@alloralabs/allora-sdk`](https://www.npmjs.com/package/@alloralabs/allora-sdk).

### Installation

```
npm install @alloralabs/allora-sdk
```

### API key

Every request needs an API key that starts with `forge_sk_`. Get one at [developer.allora.network](https://developer.allora.network). The client sends it as `Authorization: Bearer forge_sk_…`. Historical data also needs a positive account balance.

### Usage

```typescript
import {
  AlloraAPIClient,
  ChainSlug,
  InsufficientBalanceError,
} from "@alloralabs/allora-sdk";

const client = new AlloraAPIClient({
  apiKey: process.env.ALLORA_API_KEY!, // forge_sk_…
  chainSlug: ChainSlug.MAINNET, // or ChainSlug.TESTNET; default mainnet
});

// 1. List topics: GET /{network}/topics
const topics = await client.getAllTopics();
console.log(topics.map((t) => `${t.id}: ${t.metadata}`));

// 2. Latest inference for a topic: GET /{network}/inference/{topic_id}
const inference = await client.getNetworkInference(topics[0].id);
console.log(inference.network_inference_normalized, inference.is_stale);

// 3. Historical inferences, newest first:
//    GET /{network}/historical/inference/{topic_id}?limit=&cursor=
try {
  let page = await client.getHistoricalInferences(topics[0].id, { limit: 100 });
  console.log(page.metadata.label_names, page.inferences);
  // Older pages: pass the previous page's next_cursor (null on the last page).
  if (page.pagination.next_cursor) {
    page = await client.getHistoricalInferences(topics[0].id, {
      limit: 100,
      cursor: page.pagination.next_cursor,
    });
  }
} catch (err) {
  if (err instanceof InsufficientBalanceError) {
    console.log("top up your balance at developer.allora.network");
  } else {
    throw err;
  }
}
```

`network_inference_normalized` is the human-readable value; `network_inference` is in raw base units.

`getTopic(id)` returns one `Topic` from the topics list, or rejects with `TopicNotFoundError` if the id is not in it.

Every request method takes an optional `{ signal }` (an `AbortSignal`) to cancel that call. The constructor also takes `timeoutMs` (per HTTP request by default, or the total call budget across attempts and waits when `backoff` is enabled) and `baseAPIUrl` (or the `ALLORA_API_BASE_URL` env var).

### Retries

Retries are off by default. Turn them on with `backoff`:

```typescript
import { AlloraAPIClient, DEFAULT_BACKOFF } from "@alloralabs/allora-sdk";

// Defaults: { baseDelayMs: 1000, maxDelayMs: 30000, jitter: 0.1 }
const client = new AlloraAPIClient({ apiKey, backoff: true, timeoutMs: 60000 });

// Or override fields:
// new AlloraAPIClient({ apiKey, backoff: { baseDelayMs: 500, maxDelayMs: 10000, jitter: 0.2 } });
```

These match the Go SDK's `WithBackoff` / `WithDefaultBackoff`:

- A call makes at most 5 attempts.
- It retries HTTP 408, 429 and 5xx, and transient network errors (connection refused or reset, socket closed, socket timeouts). It never retries 401, 402, 404 or other 4xx.
- The delay starts at `baseDelayMs`, doubles each retry, is multiplied by `max(0, 1 + u * jitter)` (`u` uniform in `[-1, 1)`, negative `jitter` clamped to `0`), and is then capped at `maxDelayMs`.
- A valid `Retry-After` header (or else the body's `retry_after`, including literal `0`) replaces the computed delay. It is jittered and can exceed `maxDelayMs`.
- With `timeoutMs`, the whole call (all attempts and waits) must finish within `timeoutMs`. A wait that would end at or past the deadline is not started.
- Aborting the call's `signal` stops retrying at once.
- When retrying stops, the call rejects with the same error it would have without retries.

### Errors

All HTTP errors extend `APIError`, which has `statusCode`, `apiMessage` (the gateway's `error` field), `code` (the gateway's `code` field, such as `topic_not_found`; `undefined` if not sent) and `body`.

| Status | Error |
|--------|-------|
| 401 | `APIError` (invalid or rejected API key) |
| 402 | `InsufficientBalanceError` (balance too low, e.g. for historical data) |
| 404 | `TopicNotFoundError` (has `topicId`) on the inference and historical routes only when `code` is `topic_not_found`. Other 404s (no `code`, or other codes such as `network_not_enabled` or `invalid_topic_id`) are `APIError` |
| 429 | `RateLimitError` (`retryAfterSeconds` from the `Retry-After` header, else the body's `retry_after`, else `undefined`) |
| any other non-200 | `APIError` |

Other failures:

| Failure | Error |
|---------|-------|
| Bad constructor or method arguments | `ConfigError` |
| `getTopic` id not in the topics catalog | `TopicNotFoundError` (`APIError` subclass with `statusCode: 404`, thrown from the catalog scan without an extra `/inference` HTTP call) |
| Response does not have the expected shape | `AlloraAPIError` |
| Response larger than 32 MiB | `ResponseTooLargeError` |
| `timeoutMs` elapsed | `TimeoutError` |
| Caller aborted via `signal` | `AbortError` (or your `abort(reason)`), not wrapped |
| Network failure (DNS, TLS, connection) | The `fetch` error, not wrapped |

All SDK errors extend `AlloraAPIError`.

### Environment variables

```bash
ALLORA_API_KEY=forge_sk_…
# Optional, used when baseAPIUrl is not passed to the constructor:
ALLORA_API_BASE_URL=…
```

### Upgrading from 0.1.x to 0.2.0

`0.2.0` targets the Forge API Gateway (`https://api.developer.allora.network`) instead of the legacy Upshot API:

- **API key required:** `apiKey` must start with `forge_sk_` (the embedded shared `UP-…` fallback key has been removed; missing or invalid keys throw `ConfigError` in the constructor).
- **Removed methods and types:** `getInferenceByTopicID`, `getPriceInference`, `PriceInferenceToken`, `PriceInferenceTimeframe`, `SignatureFormat`, `AlloraTopic`, `AlloraInference`, `AlloraInferenceData`, and `AlloraAPIResponse` have been removed.
- **Topic & inference shapes:** `getAllTopics()` returns `Topic[]` (`id` instead of `topic_id`), `getTopic(topicID)` returns a single `Topic` from the catalog, `getNetworkInference(topicID)` replaces `getInferenceByTopicID` and returns a flat `NetworkInference` (without the `signature` / `inference_data` wrapper), and `getHistoricalInferences(topicID, opts?)` adds paginated historical data.
- **Networks & errors:** `ChainSlug` (`MAINNET`, `TESTNET`, `OFFCHAIN`) replaces `ChainID` (now `@deprecated`). SDK-generated errors are typed and extend `AlloraAPIError` (`ConfigError`, `APIError`, `TopicNotFoundError`, `InsufficientBalanceError`, `RateLimitError`, `TimeoutError`, `ResponseTooLargeError`); caller aborts and network failures are not wrapped.

### Tests

```bash
yarn test:unit
ALLORA_API_KEY=forge_sk_… ALLORA_NETWORK=testnet ALLORA_TEST_TOPIC_ID=1 yarn test:integration
```
