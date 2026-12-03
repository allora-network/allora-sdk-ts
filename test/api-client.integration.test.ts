import {
  AlloraAPIClient,
  APIError,
  ChainSlug,
  HistoricalInferencesResponse,
  InsufficientBalanceError,
} from "../src/v2";

const DEFAULT_TEST_TIMEOUT = 30000;
const apiKey = process.env.ALLORA_API_KEY ?? "";
const hasForgeKey = apiKey.startsWith("forge_sk_") && !apiKey.includes("…");
const topicId = Number(process.env.ALLORA_TEST_TOPIC_ID ?? "1");
const validTopicId = Number.isInteger(topicId) && topicId > 0;

const describeIntegration =
  hasForgeKey && validTopicId ? describe : describe.skip;

describeIntegration("AlloraAPIClient Integration Tests", () => {
  let client: AlloraAPIClient;

  beforeAll(() => {
    client = new AlloraAPIClient({
      chainSlug: (process.env.ALLORA_NETWORK as ChainSlug) || ChainSlug.TESTNET,
      apiKey,
      baseAPIUrl: process.env.ALLORA_API_BASE_URL,
    });
  });

  describe("getAllTopics", () => {
    it(
      "should fetch wire Topic catalog from the gateway",
      async () => {
        const topics = await client.getAllTopics();
        expect(Array.isArray(topics)).toBe(true);
        expect(topics.length).toBeGreaterThan(0);
        expect(topics[0]).toHaveProperty("id");
        expect(topics[0]).toHaveProperty("metadata");
        expect(topics[0]).not.toHaveProperty("topic_id");
        console.log(
          `topics count=${topics.length} first=${topics[0].metadata}`,
        );
      },
      DEFAULT_TEST_TIMEOUT,
    );
  });

  describe("getNetworkInference", () => {
    it(
      "should fetch the latest flat inference",
      async () => {
        const inference = await client.getNetworkInference(topicId);
        expect(inference.topic_id).toBe(topicId);
        expect(typeof inference.network_inference_normalized).toBe("string");
        expect(
          (inference.network_inference_normalized ?? "").length,
        ).toBeGreaterThan(0);
        expect(inference).not.toHaveProperty("inference_data");
        console.log(
          "topic=" +
            topicId +
            " normalized=" +
            inference.network_inference_normalized,
        );
      },
      DEFAULT_TEST_TIMEOUT,
    );
  });

  describe("getHistoricalInferences", () => {
    // Keys without enough balance get HTTP 402; that must surface as
    // InsufficientBalanceError. Funded keys get a page.
    it(
      "should return a page or InsufficientBalanceError",
      async () => {
        let page: HistoricalInferencesResponse;
        try {
          page = await client.getHistoricalInferences(topicId, {
            limit: 5,
          });
        } catch (err) {
          expect(err).toBeInstanceOf(InsufficientBalanceError);
          expect(err).toBeInstanceOf(APIError);
          expect((err as APIError).statusCode).toBe(402);
          console.log("historical: 402 " + (err as APIError).apiMessage);
          return;
        }
        expect(page.metadata.topic_id).toBe(topicId);
        expect(Array.isArray(page.inferences)).toBe(true);
        expect(page.inferences.length).toBeLessThanOrEqual(5);
        console.log(
          "historical rows=" +
            page.pagination.rows_returned +
            " next_cursor=" +
            page.pagination.next_cursor,
        );
      },
      DEFAULT_TEST_TIMEOUT,
    );
  });
});

describe("AlloraAPIClient Integration gate", () => {
  it("documents forge_sk requirement when key missing", () => {
    if (!hasForgeKey || !validTopicId) {
      console.warn(
        "Skipping live integration tests: set ALLORA_API_KEY=forge_sk_… and ALLORA_TEST_TOPIC_ID",
      );
    }
    expect(true).toBe(true);
  });
});
