import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * VectorService: startup verification (and dimension discovery), the readiness
 * gate, the env-var Ollama path with retries on network/5xx errors, and the
 * per-org assignment path (Ollama-style and OpenAI-style providers, refused
 * providers, and the fallback when the assignment path fails).
 */

const http = vi.hoisted(() => ({
  instancePost: vi.fn(),
  post: vi.fn(),
}));
const fetchConfig = vi.hoisted(() => vi.fn());

vi.mock("axios", () => {
  const isAxiosError = (e: unknown) =>
    !!e && typeof e === "object" && "isAxiosError" in e;
  return {
    default: {
      create: () => ({ post: http.instancePost }),
      post: http.post,
      isAxiosError,
    },
  };
});
vi.mock("./embeddingAssignmentClient", () => ({
  fetchEmbeddingAssignmentConfig: fetchConfig,
}));

/** A fresh module per test: the singleton and its readiness are module state. */
async function load() {
  vi.resetModules();
  return (await import("./vector.service")).VectorService;
}

const vec = (n: number) => Array.from({ length: n }, (_, i) => i / n);
const embedReply = (v: number[]) => ({ data: { model: "m", embeddings: [v] } });
const axiosError = (status?: number) =>
  Object.assign(new Error(status ? `HTTP ${status}` : "ECONNRESET"), {
    isAxiosError: true,
    response: status ? { status } : undefined,
  });

beforeEach(() => {
  http.instancePost.mockReset();
  http.post.mockReset();
  fetchConfig.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

describe("initialize", () => {
  it("verifies Ollama with a test embedding and becomes ready", async () => {
    const V = await load();
    http.instancePost.mockResolvedValue(embedReply(vec(768)));
    expect(V.isReady()).toBe(false);

    await V.initialize();

    expect(http.instancePost).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/embed$/),
      { model: V.getMetadata().model, input: "test" },
    );
    expect(V.getMetadata()).toMatchObject({ dimension: 768, ready: true });
  });

  it("adopts the model's real dimension when it differs from the table", async () => {
    const V = await load();
    http.instancePost.mockResolvedValue(embedReply(vec(5)));
    await V.initialize();
    expect(V.getMetadata().dimension).toBe(5);
  });

  it("shares one verification between concurrent callers and is idempotent", async () => {
    const V = await load();
    http.instancePost.mockResolvedValue(embedReply(vec(768)));
    await Promise.all([V.initialize(), V.initialize()]);
    await V.initialize();
    expect(http.instancePost).toHaveBeenCalledTimes(1);
  });

  it("fails on an empty embedding, and can be retried afterwards", async () => {
    const V = await load();
    http.instancePost.mockResolvedValueOnce({ data: { embeddings: [] } });
    await expect(V.initialize()).rejects.toThrow(
      /Failed to initialize VectorService/,
    );
    expect(V.isReady()).toBe(false);

    http.instancePost.mockResolvedValueOnce(embedReply(vec(768)));
    await V.initialize();
    expect(V.isReady()).toBe(true);
  });
});

describe("generateEmbedding: env-var Ollama", () => {
  async function ready() {
    const V = await load();
    http.instancePost.mockResolvedValueOnce(embedReply(vec(768)));
    await V.initialize();
    http.instancePost.mockReset();
    return V;
  }

  it("refuses before initialize()", async () => {
    const V = await load();
    await expect(V.generateEmbedding("x")).rejects.toThrow(/not initialized/);
  });

  it("returns the embedding without consulting the assignment when there is no token", async () => {
    const V = await ready();
    http.instancePost.mockResolvedValue(embedReply(vec(768)));
    expect(await V.generateEmbedding("hello")).toHaveLength(768);
    expect(fetchConfig).not.toHaveBeenCalled();
  });

  it("rejects an embedding of the wrong dimension", async () => {
    const V = await ready();
    http.instancePost.mockResolvedValue(embedReply(vec(3)));
    await expect(V.generateEmbedding("x")).rejects.toThrow(
      "Expected 768 dimensions, got 3",
    );
  });

  it.each([
    ["a network error", axiosError()],
    ["a 503", axiosError(503)],
  ])("retries %s with backoff", async (_c, err) => {
    const V = await ready();
    vi.useFakeTimers();
    http.instancePost
      .mockRejectedValueOnce(err)
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(embedReply(vec(768)));
    const p = V.generateEmbedding("x");
    await vi.advanceTimersByTimeAsync(999);
    expect(http.instancePost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1 + 2000);
    expect(await p).toHaveLength(768);
    expect(http.instancePost).toHaveBeenCalledTimes(3);
  });

  it("gives up after three attempts", async () => {
    const V = await ready();
    vi.useFakeTimers();
    http.instancePost.mockRejectedValue(axiosError(500));
    const p = V.generateEmbedding("x");
    const settled = expect(p).rejects.toThrow("HTTP 500");
    await vi.advanceTimersByTimeAsync(3000);
    await settled;
    expect(http.instancePost).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a 4xx", axiosError(400), "HTTP 400"],
    ["a non-axios error", new Error("bad"), "bad"],
    ["a thrown string", "weird", "weird"],
  ])("does not retry %s", async (_c, err, message) => {
    const V = await ready();
    http.instancePost.mockRejectedValue(err);
    await expect(V.generateEmbedding("x")).rejects.toThrow(message);
    expect(http.instancePost).toHaveBeenCalledTimes(1);
  });

  it("falls back to Ollama when the token has no assignment", async () => {
    const V = await ready();
    http.instancePost.mockResolvedValue(embedReply(vec(768)));
    await V.generateEmbedding("x", "tok");
    expect(fetchConfig).toHaveBeenCalledWith("tok");
    expect(http.post).not.toHaveBeenCalled();
  });
});

describe("generateEmbedding: assignment config", () => {
  it("calls an Ollama-style provider at its endpoint with its key", async () => {
    const V = await load();
    fetchConfig.mockResolvedValue({
      provider: "ollama",
      api_endpoint: "https://gpu",
      api_key: "k",
      model: "bge-m3",
    });
    http.post.mockResolvedValue({ data: { embeddings: [[1, 2]] } });

    expect(await V.generateEmbedding("x", "tok")).toEqual([1, 2]);
    const [url, body, config] = http.post.mock.calls[0];
    expect(url).toBe("https://gpu/api/embed");
    expect(body).toEqual({ model: "bge-m3", input: "x" });
    expect(config.headers).toEqual({ Authorization: "Bearer k" });
  });

  it("sends boucio (no endpoint, no key) to OLLAMA_URL without auth", async () => {
    const V = await load();
    fetchConfig.mockResolvedValue({
      provider: "boucio",
      api_endpoint: "",
      api_key: null,
      model: "m",
    });
    http.post.mockResolvedValue({ data: { embeddings: [[3]] } });
    await V.generateEmbedding("x", "tok");
    expect(http.post.mock.calls[0][0]).toMatch(/\/api\/embed$/);
    expect(http.post.mock.calls[0][2].headers).toEqual({});
  });

  it("calls an OpenAI-style provider at /embeddings", async () => {
    const V = await load();
    fetchConfig.mockResolvedValue({
      provider: "openai",
      api_endpoint: "https://api.openai.com/v1",
      api_key: "sk",
      model: "text-embedding-3-small",
    });
    http.post.mockResolvedValue({ data: { data: [{ embedding: [4, 5] }] } });

    expect(await V.generateEmbedding("x", "tok")).toEqual([4, 5]);
    expect(http.post.mock.calls[0][0]).toBe(
      "https://api.openai.com/v1/embeddings",
    );
    expect(http.post.mock.calls[0][2].headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer sk",
    });
  });

  it("omits the key header for an OpenAI-style provider without one", async () => {
    const V = await load();
    fetchConfig.mockResolvedValue({
      provider: "custom",
      api_endpoint: "https://e",
      api_key: null,
      model: "m",
    });
    http.post.mockResolvedValue({ data: { data: [{ embedding: [1] }] } });
    await V.generateEmbedding("x", "tok");
    expect(http.post.mock.calls[0][2].headers).toEqual({
      "Content-Type": "application/json",
    });
  });

  it.each([
    ["a provider without embeddings", { provider: "anthropic" }, null],
    ["an empty Ollama-style answer", { provider: "ollama" }, { data: {} }],
    [
      "an empty OpenAI-style answer",
      { provider: "azure" },
      { data: { data: [] } },
    ],
  ])("falls back to env-var Ollama on %s", async (_c, cfg, reply) => {
    const V = await load();
    fetchConfig.mockResolvedValue({
      api_endpoint: "https://e",
      api_key: null,
      model: "m",
      ...cfg,
    });
    if (reply) http.post.mockResolvedValue(reply);
    // Not initialized: the fallback refuses, which proves it was reached.
    await expect(V.generateEmbedding("x", "tok")).rejects.toThrow(
      /not initialized/,
    );
    if (!reply) expect(http.post).not.toHaveBeenCalled();
  });
});
