import {
  AlloraAPIClient,
  AlloraAPIError,
  APIError,
  ChainSlug,
  ConfigError,
  DefaultAPIBaseURL,
  MAX_API_RESPONSE_BYTES,
  InsufficientBalanceError,
  RateLimitError,
  ResponseTooLargeError,
  TimeoutError,
  TopicNotFoundError,
} from "../src/v2";
import { parseRetryAfterMs } from "../src/v2/gateway";
import {
  mockGatewayTopicsResponse,
  mockHistoricalInferencesResponse,
  mockNetworkInference,
  mockTopic,
} from "./mockData";

const TEST_KEY = "forge_sk_test_key_123";

function withTrailingSlash(url: string): string {
  return url.replace(/\/?$/, "/");
}

function jsonResponse(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  return new Response(text, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(bytes.byteLength),
    },
  });
}

describe("AlloraAPIClient Unit Tests", () => {
  let client: AlloraAPIClient;
  let mockFetch: jest.Mock;

  beforeEach(() => {
    mockFetch = jest.fn();
    global.fetch = mockFetch;

    client = new AlloraAPIClient({
      chainSlug: ChainSlug.TESTNET,
      apiKey: TEST_KEY,
      baseAPIUrl: "https://gateway.test",
    });
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  describe("constructor", () => {
    it("rejects empty key", () => {
      expect(() => new AlloraAPIClient({ apiKey: "" })).toThrow(ConfigError);
    });

    it("rejects undefined key at runtime", () => {
      expect(
        () =>
          new AlloraAPIClient({
            apiKey: undefined as unknown as string,
          }),
      ).toThrow(ConfigError);
    });

    it("rejects keys without the forge_sk_ prefix", () => {
      expect(
        () => new AlloraAPIClient({ apiKey: "legacy-shared-key-123" }),
      ).toThrow(/forge_sk_/);
    });

    it("rejects non-string apiKey and baseAPIUrl with ConfigError", () => {
      expect(
        () => new AlloraAPIClient(null as unknown as { apiKey: string }),
      ).toThrow(ConfigError);
      for (const badKey of [123, {}, true, null]) {
        expect(
          () =>
            new AlloraAPIClient({
              apiKey: badKey as unknown as string,
            }),
        ).toThrow(ConfigError);
      }
      for (const badBase of [123, {}, true, null]) {
        expect(
          () =>
            new AlloraAPIClient({
              apiKey: TEST_KEY,
              baseAPIUrl: badBase as unknown as string,
            }),
        ).toThrow(ConfigError);
      }
    });

    it("rejects CR/LF/NUL/control characters in apiKey without echoing the key", () => {
      for (const badKey of [
        "forge_sk_secret\r\nInjected: 1",
        "forge_sk_secret\nbar",
        "forge_sk_secret\0bar",
        "forge_sk_secret\tbar",
        "forge_sk_secret\u007fbar",
        "forge_sk_…",
      ]) {
        let caught: unknown;
        try {
          new AlloraAPIClient({ apiKey: badKey });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).not.toContain("forge_sk_");
      }
    });

    it("rejects empty baseAPIUrl", () => {
      expect(
        () => new AlloraAPIClient({ apiKey: TEST_KEY, baseAPIUrl: "   " }),
      ).toThrow(/baseAPIUrl is empty/);
    });

    it("rejects non-https remote baseAPIUrl", () => {
      expect(
        () =>
          new AlloraAPIClient({
            apiKey: TEST_KEY,
            baseAPIUrl: "http://evil.example",
          }),
      ).toThrow(/must use https/);
    });

    it("allows http://localhost", () => {
      const c = new AlloraAPIClient({
        apiKey: TEST_KEY,
        baseAPIUrl: "http://localhost:8082",
      });
      expect(c["baseAPIUrl"]).toBe("http://localhost:8082/");
    });

    it("rejects baseAPIUrl with credentials, query string, or fragment", () => {
      for (const badBase of [
        "https://user:pass@gateway.test",
        "https://user@gateway.test",
        "https://:pass@gateway.test",
        "https://gateway.test?foo=bar",
        "https://gateway.test?",
        "https://gateway.test#frag",
        "https://gateway.test#",
      ]) {
        let caught: unknown;
        try {
          new AlloraAPIClient({ apiKey: TEST_KEY, baseAPIUrl: badBase });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).not.toContain("pass");
      }
    });

    it("defaults to gateway + mainnet", () => {
      const prev = process.env.ALLORA_API_BASE_URL;
      delete process.env.ALLORA_API_BASE_URL;
      try {
        const c = new AlloraAPIClient({ apiKey: TEST_KEY });
        expect(c["baseAPIUrl"]).toBe(withTrailingSlash(DefaultAPIBaseURL));
        expect(c["network"]).toBe(ChainSlug.MAINNET);
      } finally {
        if (prev === undefined) {
          delete process.env.ALLORA_API_BASE_URL;
        } else {
          process.env.ALLORA_API_BASE_URL = prev;
        }
      }
    });

    it("reads ALLORA_API_BASE_URL when baseAPIUrl omitted", () => {
      const prev = process.env.ALLORA_API_BASE_URL;
      process.env.ALLORA_API_BASE_URL = "https://env-gateway.example/";
      try {
        const c = new AlloraAPIClient({ apiKey: TEST_KEY });
        expect(c["baseAPIUrl"]).toBe("https://env-gateway.example/");
      } finally {
        if (prev === undefined) {
          delete process.env.ALLORA_API_BASE_URL;
        } else {
          process.env.ALLORA_API_BASE_URL = prev;
        }
      }
    });

    it("falls back when baseAPIUrl is empty string", () => {
      const prev = process.env.ALLORA_API_BASE_URL;
      delete process.env.ALLORA_API_BASE_URL;
      try {
        const c = new AlloraAPIClient({
          apiKey: TEST_KEY,
          baseAPIUrl: "",
        });
        expect(c["baseAPIUrl"]).toBe(withTrailingSlash(DefaultAPIBaseURL));
      } finally {
        if (prev === undefined) {
          delete process.env.ALLORA_API_BASE_URL;
        } else {
          process.env.ALLORA_API_BASE_URL = prev;
        }
      }
    });

    it("accepts overrides and testnet", () => {
      const c = new AlloraAPIClient({
        apiKey: TEST_KEY,
        chainSlug: ChainSlug.TESTNET,
        baseAPIUrl: "https://custom-gateway",
      });
      expect(c["baseAPIUrl"]).toBe("https://custom-gateway/");
      expect(c["network"]).toBe(ChainSlug.TESTNET);
    });

    it("rejects invalid chainSlug", () => {
      expect(
        () =>
          new AlloraAPIClient({
            apiKey: TEST_KEY,
            chainSlug: "bogus" as ChainSlug,
          }),
      ).toThrow(ConfigError);
    });

    it("rejects non-finite timeoutMs", () => {
      expect(
        () =>
          new AlloraAPIClient({
            apiKey: TEST_KEY,
            timeoutMs: Infinity,
          }),
      ).toThrow(ConfigError);
    });

    it("rejects timeoutMs above setTimeout ceiling", () => {
      expect(
        () =>
          new AlloraAPIClient({
            apiKey: TEST_KEY,
            timeoutMs: 3_000_000_000,
          }),
      ).toThrow(ConfigError);
    });
  });

  describe("request cancellation", () => {
    it("aborts only the call that received the signal", async () => {
      const ac = new AbortController();
      mockFetch.mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) => {
          return new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error("expected signal"));
              return;
            }
            if (signal.aborted) {
              reject(
                signal.reason ?? new DOMException("Aborted", "AbortError"),
              );
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                reject(
                  signal.reason ?? new DOMException("Aborted", "AbortError"),
                );
              },
              { once: true },
            );
          });
        },
      );

      const pending = client.getAllTopics({ signal: ac.signal });
      ac.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });

      mockFetch.mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) => {
          expect(init?.signal?.aborted).not.toBe(true);
          return Promise.resolve(jsonResponse(mockGatewayTopicsResponse));
        },
      );
      const topics = await client.getAllTopics();
      expect(topics).toHaveLength(1);
    });

    it("prefers caller abort over a racing response or error in gatewayGet and getTopic", async () => {
      const ac = new AbortController();
      const customReason = new Error("caller cancelled");
      mockFetch.mockImplementationOnce(async () => {
        ac.abort(customReason);
        return jsonResponse({ error: "boom" }, 500);
      });
      await expect(client.getTopic(72, { signal: ac.signal })).rejects.toBe(
        customReason,
      );

      mockFetch.mockClear();
      const ac2 = new AbortController();
      let pulled = false;
      mockFetch.mockImplementationOnce(async () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled = true;
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify(mockGatewayTopicsResponse),
                ),
              );
              ac2.abort();
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, { status: 200 });
      });
      await expect(
        client.getAllTopics({ signal: ac2.signal }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(pulled).toBe(true);
    });

    it("rejects immediately without calling fetch when signal is already aborted", async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(
        client.getNetworkInference(72, { signal: ac.signal }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects with TimeoutError when timeoutMs elapses before fetch resolves", async () => {
      const timedClient = new AlloraAPIClient({
        chainSlug: ChainSlug.TESTNET,
        apiKey: TEST_KEY,
        baseAPIUrl: "https://gateway.test",
        timeoutMs: 20,
      });
      mockFetch.mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );
      const err = await timedClient.getAllTopics().catch((e) => e);
      expect(err).toBeInstanceOf(TimeoutError);
      expect(err).toMatchObject({ timeoutMs: 20 });
    });

    it("prefers TimeoutError when fetch resolves after timeoutMs fires", async () => {
      const timedClient = new AlloraAPIClient({
        chainSlug: ChainSlug.TESTNET,
        apiKey: TEST_KEY,
        baseAPIUrl: "https://gateway.test",
        timeoutMs: 10,
      });
      mockFetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve(jsonResponse(mockGatewayTopicsResponse)),
              35,
            );
          }),
      );
      const err = await timedClient.getAllTopics().catch((e) => e);
      expect(err).toBeInstanceOf(TimeoutError);
      expect(err).toMatchObject({ timeoutMs: 10 });
    });
  });

  describe("getAllTopics", () => {
    it("hits gateway path with Bearer auth and returns wire Topic", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(mockGatewayTopicsResponse));

      const topics = await client.getAllTopics();

      expect(topics).toHaveLength(1);
      expect(topics[0].id).toBe(mockTopic.id);
      expect(topics[0].metadata).toBe("BTC 5min");
      expect(topics[0].epoch_length).toBe(720);
      expect(topics[0].creator).toBe("allo1…");
      expect(topics[0]).not.toHaveProperty("topic_id");
      expect(topics[0]).not.toHaveProperty("topic_name");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/topics",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TEST_KEY}`,
          }),
        }),
      );
    });

    it("throws AlloraAPIError (not APIError) on empty 200 body", async () => {
      mockFetch.mockResolvedValueOnce(new Response("", { status: 200 }));
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(AlloraAPIError);
      expect(err).not.toBeInstanceOf(APIError);
    });

    it("throws when topics array is missing", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ network: "testnet" }));
      await expect(client.getAllTopics()).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("throws AlloraAPIError for null topic entries", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ topics: [null, mockGatewayTopicsResponse.topics[0]] }),
      );
      await expect(client.getAllTopics()).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("throws AlloraAPIError for unsafe integer topic ids", async () => {
      for (const badId of [1e21, Number.MAX_SAFE_INTEGER + 1]) {
        mockFetch.mockResolvedValueOnce(
          jsonResponse({ topics: [{ id: badId }] }),
        );
        await expect(client.getAllTopics()).rejects.toBeInstanceOf(
          AlloraAPIError,
        );
      }
    });

    it("throws APIError on non-200", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "forbidden" }, 403),
      );
      await expect(client.getAllTopics()).rejects.toBeInstanceOf(APIError);
    });

    it("parses error message from body", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "nope" }, 402));
      await expect(client.getAllTopics()).rejects.toMatchObject({
        statusCode: 402,
        apiMessage: "nope",
      });
    });
  });

  describe("getTopic", () => {
    it("strips wire-supplied latest_network_inference from returned topics", async () => {
      const wireTopic = {
        ...mockGatewayTopicsResponse.topics[0],
        latest_network_inference: { topic_id: 72 },
      };
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ topics: [wireTopic] }))
        .mockResolvedValueOnce(jsonResponse({ topics: [wireTopic] }));

      const single = await client.getTopic(72);
      expect(single).toEqual(mockTopic);
      expect(single).not.toHaveProperty("latest_network_inference");

      const all = await client.getAllTopics();
      expect(all).toEqual([mockTopic]);
      expect(all[0]).not.toHaveProperty("latest_network_inference");
    });

    it("returns the catalog topic with a single request", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(mockGatewayTopicsResponse));

      const topic = await client.getTopic(72);
      expect(topic).toEqual(mockTopic);
      expect(topic).not.toHaveProperty("latest_network_inference");
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/topics",
        expect.any(Object),
      );
    });

    it("ignores malformed sibling catalog rows", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          topics: [
            mockGatewayTopicsResponse.topics[0],
            { id: 0 },
            { id: "abc" },
          ],
        }),
      );

      const topic = await client.getTopic(72);
      expect(topic.id).toBe(72);
    });

    it("rejects a present string-id row as wire fault, not TopicNotFoundError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          topics: [{ ...mockGatewayTopicsResponse.topics[0], id: "72" }],
        }),
      );

      await expect(client.getTopic(72)).rejects.toEqual(
        expect.objectContaining({
          name: "AlloraAPIError",
          message: expect.stringContaining("not a JSON number"),
        }),
      );
    });

    it("throws TopicNotFoundError for unknown id without extra inference call", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(mockGatewayTopicsResponse));
      const err = await client.getTopic(999).catch((e) => e);
      expect(err).toBeInstanceOf(TopicNotFoundError);
      expect(err).toBeInstanceOf(APIError);
      expect(err).toMatchObject({
        topicId: 999,
        statusCode: 404,
        apiMessage: "",
        message: "topic not found: 999",
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("rejects non-positive topicID without fetching", async () => {
      await expect(client.getTopic(0)).rejects.toBeInstanceOf(ConfigError);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("getNetworkInference", () => {
    it("returns the flat gateway payload without nested wrapping", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(mockNetworkInference));

      const inference = await client.getNetworkInference(72);

      expect(inference.network_inference_normalized).toBe("0.00006678");
      expect(inference.network_inference).toBe("66781380725120668592");
      expect(inference.topic_id).toBe(72);
      expect(inference.timestamp_ms).toBe(1784025644244);
      expect(inference).not.toHaveProperty("inference_data");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/inference/72",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TEST_KEY}`,
          }),
        }),
      );
    });

    it("rejects non-positive and unsafe integer topicID", async () => {
      for (const badId of [0, -1, 1.5, 1e21, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(client.getNetworkInference(badId)).rejects.toBeInstanceOf(
          ConfigError,
        );
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects unsafe integer topic_id in response", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ ...mockNetworkInference, topic_id: 1e21 }),
      );
      await expect(client.getNetworkInference(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("rejects unexpected 200 shapes", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ count: 1 }));
      await expect(client.getNetworkInference(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("rejects when response topic_id does not match the request", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ ...mockNetworkInference, topic_id: 999 }),
      );
      await expect(client.getNetworkInference(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("allows stale payloads without inference values", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          topic_id: 42,
          is_stale: true,
          seconds_late: 900,
          token_decimals: 9,
          cached_at: "2026-01-01T00:00:00Z",
        }),
      );
      const ni = await client.getNetworkInference(42);
      expect(ni.is_stale).toBe(true);
      expect(ni.seconds_late).toBe(900);
    });

    it("maps 404 with code topic_not_found to TopicNotFoundError (an APIError)", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          { error: "topic 9999 missing", code: "topic_not_found" },
          404,
        ),
      );
      const err = await client.getNetworkInference(9999).catch((e) => e);
      expect(err).toBeInstanceOf(TopicNotFoundError);
      expect(err).toBeInstanceOf(APIError);
      expect(err).toMatchObject({
        topicId: 9999,
        statusCode: 404,
        code: "topic_not_found",
        apiMessage: "topic 9999 missing",
      });
      expect(err.message).toContain("topic 9999 missing");
    });

    it("keeps 404 without code as plain APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: 'invalid network "offchain"' }, 404),
      );
      const err = await client.getNetworkInference(9999).catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err).not.toBeInstanceOf(TopicNotFoundError);
      expect(err).toMatchObject({ statusCode: 404, code: undefined });
    });

    it("keeps 503 (unknown topic today) as plain APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "inference not available" }, 503),
      );
      const err = await client.getNetworkInference(9999).catch((e) => e);
      expect(err).toBeInstanceOf(APIError);
      expect(err).not.toBeInstanceOf(TopicNotFoundError);
      expect(err.statusCode).toBe(503);
    });
  });

  describe("HTTP error mapping", () => {
    it("401 → APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "missing or invalid api key" }, 401),
      );
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err).toMatchObject({
        statusCode: 401,
        apiMessage: "missing or invalid api key",
      });
    });

    it("402 → InsufficientBalanceError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          { error: "insufficient balance for historical access" },
          402,
        ),
      );
      const err = await client.getHistoricalInferences(1).catch((e) => e);
      expect(err).toBeInstanceOf(InsufficientBalanceError);
      expect(err).toBeInstanceOf(APIError);
      expect(err).toMatchObject({
        statusCode: 402,
        apiMessage: "insufficient balance for historical access",
      });
    });

    it("429 → RateLimitError with Retry-After seconds", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "rate limit exceeded" }), {
          status: 429,
          headers: { "Retry-After": "7" },
        }),
      );
      const err = await client.getNetworkInference(72).catch((e) => e);
      expect(err).toBeInstanceOf(RateLimitError);
      expect(err).toMatchObject({ statusCode: 429, retryAfterSeconds: 7 });
    });

    it("429 without Retry-After → retryAfterSeconds undefined", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "rate limit exceeded" }, 429),
      );
      const err = await client.getAllTopics().catch((e) => e);
      expect(err).toBeInstanceOf(RateLimitError);
      expect(err.retryAfterSeconds).toBeUndefined();
    });

    it("404 on topics list is plain APIError", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "nope" }, 404));
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(APIError);
    });

    it("500 → APIError", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500));
      const err = await client.getNetworkInference(72).catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err.statusCode).toBe(500);
      expect(err.code).toBeUndefined();
    });

    it("exposes body code on APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "bad key", code: "invalid_api_key" }, 401),
      );
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err).toMatchObject({ statusCode: 401, code: "invalid_api_key" });
    });

    it("exposes code on InsufficientBalanceError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "low", code: "insufficient_balance" }, 402),
      );
      const err = await client.getHistoricalInferences(1).catch((e) => e);
      expect(err).toBeInstanceOf(InsufficientBalanceError);
      expect(err.code).toBe("insufficient_balance");
    });

    it("tolerates non-JSON error bodies", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response("<html>bad gateway</html>", { status: 502 }),
      );
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err).toMatchObject({ statusCode: 502, apiMessage: "" });
      expect(err.code).toBeUndefined();
    });

    it("404 + code topic_not_found → TopicNotFoundError (inference and historical)", async () => {
      const body = { error: "topic not found", code: "topic_not_found" };
      mockFetch.mockResolvedValueOnce(jsonResponse(body, 404));
      const e1 = await client.getNetworkInference(72).catch((e) => e);
      expect(e1).toBeInstanceOf(TopicNotFoundError);
      expect(e1).toMatchObject({ topicId: 72, code: "topic_not_found" });

      mockFetch.mockResolvedValueOnce(jsonResponse(body, 404));
      const e2 = await client.getHistoricalInferences(72).catch((e) => e);
      expect(e2).toBeInstanceOf(TopicNotFoundError);
    });

    it.each([
      "network_not_enabled",
      "invalid_network",
      "network_not_supported",
      "invalid_topic_id",
    ])("404 + code %s stays plain APIError", async (code) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "x", code }, 404));
      const e1 = await client.getNetworkInference(72).catch((e) => e);
      expect(e1.constructor).toBe(APIError);
      expect(e1).toMatchObject({ statusCode: 404, code });

      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "x", code }, 404));
      const e2 = await client.getHistoricalInferences(72).catch((e) => e);
      expect(e2.constructor).toBe(APIError);
    });

    it("404 + topic_not_found on /topics stays plain APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "x", code: "topic_not_found" }, 404),
      );
      const err = await client.getAllTopics().catch((e) => e);
      expect(err.constructor).toBe(APIError);
    });

    it("429 falls back to body retry_after when header absent", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          { error: "rate limited", code: "rate_limited", retry_after: 12 },
          429,
        ),
      );
      const err = await client.getNetworkInference(72).catch((e) => e);
      expect(err).toBeInstanceOf(RateLimitError);
      expect(err).toMatchObject({
        retryAfterSeconds: 12,
        code: "rate_limited",
      });
    });

    it("429 prefers Retry-After header over body retry_after", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "rate limited", retry_after: 12 }),
          { status: 429, headers: { "Retry-After": "3" } },
        ),
      );
      const err = await client.getNetworkInference(72).catch((e) => e);
      expect(err.retryAfterSeconds).toBe(3);
    });

    it("429 preserves literal Retry-After: 0 without falling back to body retry_after", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: "rate limited", retry_after: 12 }),
          { status: 429, headers: { "Retry-After": "0" } },
        ),
      );
      const err = await client.getNetworkInference(72).catch((e) => e);
      expect(err).toBeInstanceOf(RateLimitError);
      expect(err.retryAfterSeconds).toBe(0);
    });

    it("429 ignores quirky numeric Retry-After dates and overflowing digits, falling back to body", async () => {
      for (const badHeader of ["1.5", "-5", "2050.5", "9".repeat(400)]) {
        mockFetch.mockResolvedValueOnce(
          new Response(
            JSON.stringify({ error: "rate limited", retry_after: 9 }),
            { status: 429, headers: { "Retry-After": badHeader } },
          ),
        );
        const err = await client.getNetworkInference(72).catch((e) => e);
        expect(err).toBeInstanceOf(RateLimitError);
        expect(err.retryAfterSeconds).toBe(9);
      }
    });
  });

  describe("parseRetryAfterMs", () => {
    it("parses integer delta-seconds including literal 0", () => {
      expect(parseRetryAfterMs("0", 1_000_000)).toBe(0);
      expect(parseRetryAfterMs(" 15 ", 1_000_000)).toBe(15_000);
    });

    it("parses RFC HTTP-date formats and clamps past dates to 0", () => {
      const now = Date.UTC(2026, 11, 2, 18, 0, 0);
      expect(parseRetryAfterMs("Wed, 02 Dec 2026 18:00:05 GMT", now)).toBe(
        5000,
      );
      expect(parseRetryAfterMs("Wednesday, 02-Dec-26 18:00:05 GMT", now)).toBe(
        5000,
      );
      expect(parseRetryAfterMs("Wed Dec  2 18:00:05 2026", now)).toBe(5000);
      expect(parseRetryAfterMs("Wed, 02 Dec 2026 17:59:50 GMT", now)).toBe(0);
    });

    it("rejects V8 Date.parse quirks, invalid calendar dates, and Infinity", () => {
      const now = Date.UTC(2026, 11, 2, 18, 0, 0);
      for (const bad of [
        null,
        "",
        "   ",
        "1.5",
        "-5",
        "2050.5",
        "2026-12-02",
        "Sat, 31 Feb 2026 18:30:00 GMT",
        "9".repeat(400),
        "garbage",
      ]) {
        expect(parseRetryAfterMs(bad, now)).toBeUndefined();
      }
    });
  });

  describe("getHistoricalInferences", () => {
    it("returns the gateway page and sends no query by default", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(mockHistoricalInferencesResponse),
      );
      const page = await client.getHistoricalInferences(72);
      expect(page).toEqual(mockHistoricalInferencesResponse);
      expect(page.pagination.next_cursor).toBe("1000");
      expect(page.inferences[0].combined_value).toEqual(["0.00006678"]);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/historical/inference/72",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TEST_KEY}`,
          }),
        }),
      );
    });

    it("sends limit and cursor query params", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          pagination: { limit: 2, next_cursor: null, rows_returned: 1 },
        }),
      );
      const page = await client.getHistoricalInferences(72, {
        limit: 2,
        cursor: "1000",
      });
      expect(page.pagination.next_cursor).toBeNull();
      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/historical/inference/72?limit=2&cursor=1000",
        expect.any(Object),
      );
    });

    it("passes opaque non-numeric cursor through unchanged", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          pagination: { limit: 2, next_cursor: null, rows_returned: 1 },
        }),
      );
      await client.getHistoricalInferences(72, {
        cursor: "opaque-cursor_v2/abc",
      });
      expect(mockFetch).toHaveBeenCalledWith(
        "https://gateway.test/testnet/historical/inference/72?cursor=opaque-cursor_v2%2Fabc",
        expect.any(Object),
      );
    });

    it("rejects bad limit / cursor / topicID before fetching", async () => {
      await expect(
        client.getHistoricalInferences(72, { limit: 0 }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(
        client.getHistoricalInferences(72, { limit: 1e21 }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(
        client.getHistoricalInferences(72, {
          limit: Number.MAX_SAFE_INTEGER + 1,
        }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(client.getHistoricalInferences(1e21)).rejects.toBeInstanceOf(
        ConfigError,
      );
      await expect(
        client.getHistoricalInferences(72, { cursor: "" }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(
        client.getHistoricalInferences(72, { cursor: "   " }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(
        client.getHistoricalInferences(72, {
          cursor: null as unknown as string,
        }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(
        client.getHistoricalInferences(72, {
          cursor: 123 as unknown as string,
        }),
      ).rejects.toBeInstanceOf(ConfigError);
      await expect(client.getHistoricalInferences(-1)).rejects.toBeInstanceOf(
        ConfigError,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects unexpected 200 shapes", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ inferences: [] }));
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );

      mockFetch.mockResolvedValueOnce(
        jsonResponse({ metadata: {}, inferences: [], pagination: {} }),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          pagination: { limit: "2", next_cursor: null, rows_returned: 0 },
        }),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          pagination: { limit: 2, next_cursor: 1000, rows_returned: 2 },
        }),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          inferences: [{ timestamp_utc: "2026-01-01T00:00:00Z" }],
        }),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("rejects missing or invalid required historical metadata fields", async () => {
      for (const badMetadata of [
        { topic_id: 72, label_names: ["y"], outlier_resistant: true },
        { network: "testnet", topic_id: 72, outlier_resistant: true },
        { network: "testnet", topic_id: 72, label_names: ["y"] },
        { ...mockHistoricalInferencesResponse.metadata, network: 123 },
        { ...mockHistoricalInferencesResponse.metadata, label_names: "y" },
        { ...mockHistoricalInferencesResponse.metadata, label_names: [1] },
        {
          ...mockHistoricalInferencesResponse.metadata,
          outlier_resistant: "true",
        },
      ]) {
        mockFetch.mockResolvedValueOnce(
          jsonResponse({
            ...mockHistoricalInferencesResponse,
            metadata: badMetadata,
          }),
        );
        await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
          AlloraAPIError,
        );
      }
    });

    it("accepts omitted pagination.next_cursor", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          pagination: { limit: 2, rows_returned: 2 },
        }),
      );
      const page = await client.getHistoricalInferences(72);
      expect(page.metadata.topic_id).toBe(72);
    });

    it("rejects when historical metadata.topic_id does not match the request", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          ...mockHistoricalInferencesResponse,
          metadata: {
            ...mockHistoricalInferencesResponse.metadata,
            topic_id: 999,
          },
        }),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        AlloraAPIError,
      );
    });

    it("maps 404 with code topic_not_found to TopicNotFoundError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          { error: "topic not found", code: "topic_not_found" },
          404,
        ),
      );
      await expect(client.getHistoricalInferences(72)).rejects.toBeInstanceOf(
        TopicNotFoundError,
      );
    });

    it("keeps 404 without code as plain APIError", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: "invalid topic_id" }, 404),
      );
      const err = await client.getHistoricalInferences(72).catch((e) => e);
      expect(err.constructor).toBe(APIError);
      expect(err).not.toBeInstanceOf(TopicNotFoundError);
      expect(err).toMatchObject({ statusCode: 404, code: undefined });
    });
  });

  describe("response size guard", () => {
    it("rejects when streamed (decompressed) bytes exceed the limit", async () => {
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

      mockFetch.mockResolvedValueOnce(
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "5129",
          },
        }),
      );

      await expect(client.getAllTopics()).rejects.toBeInstanceOf(
        ResponseTooLargeError,
      );
    });
  });
});
