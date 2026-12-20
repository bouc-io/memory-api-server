import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The summarization LLM call: one non-streaming Ollama /api/chat request with
 * the default (or given) sampling options, trimmed text back, and "" on an
 * empty answer.
 */

const post = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: { create: () => ({ post }) } }));

const { chat, SUMMARIZATION_MODEL } = await import("./llm.service");

beforeEach(() => {
  post.mockReset();
});

describe("chat", () => {
  it("posts a non-streaming chat with default options and trims the answer", async () => {
    post.mockResolvedValue({ data: { message: { content: "  merged  " } } });
    const messages = [{ role: "user" as const, content: "hi" }];

    expect(await chat(messages)).toBe("merged");
    const [url, body] = post.mock.calls[0];
    expect(url).toMatch(/\/api\/chat$/);
    expect(body).toEqual({
      model: SUMMARIZATION_MODEL,
      messages,
      stream: false,
      options: { temperature: 0.3, num_predict: 256 },
    });
  });

  it("passes the given temperature and token budget", async () => {
    post.mockResolvedValue({ data: { message: { content: "x" } } });
    await chat([], { temperature: 0, max_tokens: 10 });
    expect(post.mock.calls[0][1].options).toEqual({
      temperature: 0,
      num_predict: 10,
    });
  });

  it.each([[{}], [{ message: { content: "   " } }]])(
    "returns an empty string on an empty answer (%o)",
    async (data) => {
      post.mockResolvedValue({ data });
      expect(await chat([])).toBe("");
    },
  );

  it("lets a transport error through", async () => {
    post.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(chat([])).rejects.toThrow("ECONNREFUSED");
  });
});
