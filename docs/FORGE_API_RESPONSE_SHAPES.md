# Forge API — response shapes (SDK alignment contract)

Public TypeScript types match these gateway wire shapes.

See also: https://github.com/allora-network/allora-sdk-go/pull/29 · [ENGN-9548](https://linear.app/alloralabs/issue/ENGN-9548)

## Topics — `GET /{network}/topics`

Envelope: `{ network, count, cached_at, topics: Topic[] }`

### `Topic`

| JSON field                 | Type                   | Required |
| -------------------------- | ---------------------- | -------- |
| `id`                       | number                 | yes      |
| `creator`                  | string                 | no       |
| `metadata`                 | string                 | no       |
| `loss_method`              | string                 | no       |
| `epoch_last_ended`         | number                 | no       |
| `epoch_length`             | number                 | no       |
| `ground_truth_lag`         | number                 | no       |
| `worker_submission_window` | number                 | no       |
| `created_at`               | RFC3339 string \| null | no       |

Envelope `count` / `cached_at` are informational; the SDK does not paginate and does not assert `count === topics.length`.

`getTopic(id)` returns the matching `Topic` from this list (one request).

## Network inference — `GET /{network}/inference/{topic_id}`

Flat `NetworkInference` (prefer `network_inference_normalized` for human-readable values). The SDK sends no query parameters. The gateway can still send signing fields; the SDK does not type them.

Nested helpers: `LabeledValue` `{ label_name, value }`, `WorkerInference` `{ worker, values }`.

## Historical inference — `GET /{network}/historical/inference/{topic_id}`

Query parameters (both optional): `limit` (positive integer page size; the gateway clamps it), `cursor` (the previous page's `pagination.next_cursor`). Rows are newest first. Needs account balance; otherwise HTTP 402.

```json
{
  "metadata": {
    "network": "mainnet",
    "topic_id": 1,
    "label_names": ["y"],
    "outlier_resistant": true
  },
  "inferences": [
    {
      "timestamp_utc": "RFC3339",
      "height_tx": 0,
      "nonce": 0,
      "combined_value": ["…"],
      "naive_value": ["…"]
    }
  ],
  "pagination": { "limit": 100, "next_cursor": "12345", "rows_returned": 100 }
}
```

`next_cursor` is a string, or `null` on the last page. `combined_value` / `naive_value` follow `metadata.label_names` order.

## Error mapping notes

- On topic-scoped routes (`/inference/{topic_id}` and `/historical/inference/{topic_id}`), HTTP `404` maps to `TopicNotFoundError` only when `body.code === "topic_not_found"`. Other `404` responses (including responses with no `code` field, e.g. invalid network or path errors) remain plain `APIError`.
- `getTopic(id)` performs a single `GET /{network}/topics` request and throws `TopicNotFoundError` directly if `id` is absent from the catalog, with `statusCode: 404` set locally (a synthetic 404; no gateway 404 HTTP response is involved).
