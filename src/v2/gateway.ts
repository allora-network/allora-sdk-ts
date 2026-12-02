import { AlloraAPIError } from "./errors";
import { HistoricalInferencesResponse, NetworkInference, Topic } from "./types";

/**
 * Validate a gateway topic catalog entry.
 * Requires a JSON number positive integer `id`; other wire fields pass through.
 */
export function assertTopic(data: unknown): Topic {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AlloraAPIError(
      `gateway topic entry is not an object (got ${JSON.stringify(data)})`,
    );
  }
  const raw = data as Record<string, unknown>;
  if (typeof raw.id !== "number" || !Number.isInteger(raw.id) || raw.id <= 0) {
    throw new AlloraAPIError(
      `gateway topic missing valid id (got ${JSON.stringify(raw.id)})`,
    );
  }
  return { ...(data as Topic), id: raw.id };
}

/** Structural check: object + positive integer topic_id. */
export function assertNetworkInference(data: unknown): NetworkInference {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AlloraAPIError("gateway inference response is not an object");
  }
  const ni = data as NetworkInference;
  if (
    typeof ni.topic_id !== "number" ||
    !Number.isInteger(ni.topic_id) ||
    ni.topic_id <= 0
  ) {
    throw new AlloraAPIError(
      "gateway inference response missing numeric topic_id",
    );
  }
  return ni;
}

/** Structural check for the historical inference page envelope. */
export function assertHistoricalInferences(
  data: unknown,
): HistoricalInferencesResponse {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AlloraAPIError("gateway historical response is not an object");
  }
  const raw = data as Record<string, unknown>;
  const isObject = (v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (
    !isObject(raw.metadata) ||
    !Array.isArray(raw.inferences) ||
    !isObject(raw.pagination)
  ) {
    throw new AlloraAPIError(
      "gateway historical response missing metadata, inferences or pagination",
    );
  }
  return data as HistoricalInferencesResponse;
}
