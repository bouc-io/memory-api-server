import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The memory_embedding assignment lookup: skipped without ADMIN_API_URL or a
 * token, mapped from the admin answer, and null (fallback) on a missing
 * provider, a 404 or any other failure.
 */

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("axios", () => ({ default: http }));

const { fetchEmbeddingAssignmentConfig: fetchConfig } =
  await import("./embeddingAssignmentClient");

const saved = process.env.ADMIN_API_URL;
beforeEach(() => {
  http.get.mockReset();
  process.env.ADMIN_API_URL = "http://admin";
});
afterEach(() => {
  if (saved === undefined) delete process.env.ADMIN_API_URL;
  else process.env.ADMIN_API_URL = saved;
});

describe("fetchEmbeddingAssignmentConfig", () => {
  it("skips the call without ADMIN_API_URL or without a token", async () => {
    expect(await fetchConfig()).toBeNull();
    delete process.env.ADMIN_API_URL;
    expect(await fetchConfig("tok")).toBeNull();
    expect(http.get).not.toHaveBeenCalled();
  });

  it("asks the internal admin route with the caller's token, and maps the answer", async () => {
    http.get.mockResolvedValue({
      data: {
        model: "bge-m3",
        provider: {
          provider: "ollama",
          api_endpoint: "https://gpu",
          api_key: "k",
        },
      },
    });

    expect(await fetchConfig("tok")).toEqual({
      provider: "ollama",
      api_endpoint: "https://gpu",
      api_key: "k",
      model: "bge-m3",
    });
    const [url, config] = http.get.mock.calls[0];
    expect(url).toBe(
      "http://admin/v1/config/internal/llm-assignment/memory_embedding",
    );
    expect(config.headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("fills missing endpoint, key and model", async () => {
    http.get.mockResolvedValue({ data: { provider: { provider: "boucio" } } });
    expect(await fetchConfig("tok")).toEqual({
      provider: "boucio",
      api_endpoint: "",
      api_key: null,
      model: "",
    });
  });

  it.each([
    [
      "no provider on the assignment",
      () => http.get.mockResolvedValue({ data: { model: "m" } }),
    ],
    ["a 404", () => http.get.mockRejectedValue({ response: { status: 404 } })],
    [
      "a network error",
      () => http.get.mockRejectedValue(new Error("ECONNREFUSED")),
    ],
  ])("falls back (null) on %s", async (_c, arrange) => {
    arrange();
    expect(await fetchConfig("tok")).toBeNull();
  });
});
