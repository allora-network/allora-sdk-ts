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
  if (
    typeof raw.id !== "number" ||
    !Number.isSafeInteger(raw.id) ||
    raw.id <= 0
  ) {
    throw new AlloraAPIError(
      `gateway topic missing valid id (got ${JSON.stringify(raw.id)})`,
    );
  }
  const topic = { ...(data as Topic), id: raw.id };
  delete (topic as { latest_network_inference?: unknown })
    .latest_network_inference;
  return topic;
}

/** Structural check: object + positive integer topic_id. */
export function assertNetworkInference(data: unknown): NetworkInference {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AlloraAPIError("gateway inference response is not an object");
  }
  const ni = data as NetworkInference;
  if (
    typeof ni.topic_id !== "number" ||
    !Number.isSafeInteger(ni.topic_id) ||
    ni.topic_id <= 0
  ) {
    throw new AlloraAPIError(
      "gateway inference response has a missing or invalid topic_id",
    );
  }
  return ni;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Structural check for the historical inference page envelope. */
export function assertHistoricalInferences(
  data: unknown,
): HistoricalInferencesResponse {
  if (!isPlainObject(data)) {
    throw new AlloraAPIError("gateway historical response is not an object");
  }
  if (
    !isPlainObject(data.metadata) ||
    !Array.isArray(data.inferences) ||
    !isPlainObject(data.pagination)
  ) {
    throw new AlloraAPIError(
      "gateway historical response missing metadata, inferences or pagination",
    );
  }

  const meta = data.metadata;
  if (
    typeof meta.topic_id !== "number" ||
    !Number.isSafeInteger(meta.topic_id) ||
    meta.topic_id <= 0
  ) {
    throw new AlloraAPIError(
      "gateway historical response has a missing or invalid metadata.topic_id",
    );
  }
  if (meta.network !== undefined && typeof meta.network !== "string") {
    throw new AlloraAPIError(
      "gateway historical response metadata.network must be a string",
    );
  }
  if (meta.label_names !== undefined && !isStringArray(meta.label_names)) {
    throw new AlloraAPIError(
      "gateway historical response metadata.label_names must be a string array",
    );
  }
  if (
    meta.outlier_resistant !== undefined &&
    typeof meta.outlier_resistant !== "boolean"
  ) {
    throw new AlloraAPIError(
      "gateway historical response metadata.outlier_resistant must be a boolean",
    );
  }

  const pag = data.pagination;
  if (!isSafeNonNegativeInt(pag.limit)) {
    throw new AlloraAPIError(
      "gateway historical response has invalid pagination.limit",
    );
  }
  if (!isSafeNonNegativeInt(pag.rows_returned)) {
    throw new AlloraAPIError(
      "gateway historical response has invalid pagination.rows_returned",
    );
  }
  if (
    pag.next_cursor !== undefined &&
    pag.next_cursor !== null &&
    typeof pag.next_cursor !== "string"
  ) {
    throw new AlloraAPIError(
      "gateway historical response has invalid pagination.next_cursor",
    );
  }

  for (const row of data.inferences) {
    if (!isPlainObject(row)) {
      throw new AlloraAPIError(
        "gateway historical inference entry is not an object",
      );
    }
    if (
      typeof row.timestamp_utc !== "string" ||
      !isSafeNonNegativeInt(row.height_tx) ||
      !isSafeNonNegativeInt(row.nonce) ||
      !isStringArray(row.combined_value) ||
      !isStringArray(row.naive_value)
    ) {
      throw new AlloraAPIError(
        "gateway historical inference entry has invalid fields",
      );
    }
  }

  return data as unknown as HistoricalInferencesResponse;
}

const MONTH_INDEX: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Parse an RFC 9110 `Retry-After` header (non-negative integer delta-seconds
 * or IMF-fixdate / RFC 850 / asctime HTTP-date) into milliseconds to wait.
 * Preserves literal `0` (and past HTTP-dates as `0`); returns `undefined` when
 * absent, overflowing, or unparseable.
 */
export function parseRetryAfterMs(
  value: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  const v = value?.trim();
  if (!v) {
    return undefined;
  }
  if (/^\d+$/.test(v)) {
    const ms = Number(v) * 1000;
    return Number.isFinite(ms) ? ms : undefined;
  }

  let day: number;
  let monthName: string;
  let parsedMs: number;
  const imf = IMF_FIXDATE_RE.exec(v);
  if (imf) {
    day = Number(imf[1]);
    monthName = imf[2];
    parsedMs = Date.parse(v);
  } else {
    const rfc850 = RFC850_DATE_RE.exec(v);
    if (rfc850) {
      day = Number(rfc850[1]);
      monthName = rfc850[2];
      parsedMs = Date.parse(v);
    } else {
      const asctime = ASCTIME_DATE_RE.exec(v);
      if (!asctime) {
        return undefined;
      }
      monthName = asctime[1];
      day = Number(asctime[2]);
      parsedMs = Date.parse(`${v} GMT`);
    }
  }

  if (!Number.isFinite(parsedMs)) {
    return undefined;
  }
  const d = new Date(parsedMs);
  if (d.getUTCMonth() !== MONTH_INDEX[monthName] || d.getUTCDate() !== day) {
    return undefined;
  }
  return Math.max(0, parsedMs - nowMs);
}
