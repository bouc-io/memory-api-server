import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Memory } from "../generated/prisma/client";

/**
 * Compression helpers: findClusters groups a user's memories into connected
 * components of above-threshold similarity pairs (only components of at least
 * minSize), and compressCluster merges one through the LLM, promoting the
 * importance and voting on the category.
 */

const { mockPrisma } = await vi.hoisted(() => import("../test/helpers"));
const prisma = vi.hoisted(() => mockPrisma({ memory: ["findMany"] }));
const chat = vi.hoisted(() => vi.fn());

vi.mock("./prisma.service", () => ({ default: prisma }));
vi.mock("./vector.service", () => ({ VectorService: {} }));
vi.mock("./llm.service", () => ({ chat }));

const { findClusters, compressCluster } =
  await import("./summarization.service");

const rows = (...ids: string[]) =>
  ids.map((id) => ({ id, content: id, category: "fact", importance: "low" }));
const sqlValues = (call: number) =>
  (prisma.$queryRaw.mock.calls[call][0] as { values: unknown[] }).values;

beforeEach(() => {
  vi.clearAllMocks();
  prisma.$queryRaw.mockReset();
  prisma.memory.findMany.mockReset();
  chat.mockReset();
});

describe("findClusters", () => {
  it("skips the pair query when the user has fewer memories than minSize", async () => {
    prisma.$queryRaw.mockResolvedValueOnce(rows("a", "b"));
    expect(await findClusters("u1")).toEqual({ clusters: [] });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("returns no clusters when no pair is similar enough", async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce(rows("a", "b", "c"))
      .mockResolvedValueOnce([]);
    expect(await findClusters("u1")).toEqual({ clusters: [] });
  });

  it("joins pairs into connected components and drops the small ones", async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce(rows("a", "b", "c", "d", "e"))
      // a-b-c is a chain (component of 3); d-e is a component of 2.
      .mockResolvedValueOnce([
        { a: "a", b: "b" },
        { a: "b", b: "c" },
        { a: "a", b: "c" },
        { a: "d", b: "e" },
      ]);
    prisma.memory.findMany.mockResolvedValue([
      { id: "a" },
      { id: "b" },
      { id: "c" },
    ]);

    const result = await findClusters("u1", null, 0.8);

    expect(prisma.memory.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.memory.findMany.mock.calls[0][0].where.id.in.sort()).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(result.clusters).toHaveLength(1);
    expect(sqlValues(1)).toContain(0.8);
  });

  it("returns nothing when every component is under minSize", async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce(rows("a", "b", "c", "d"))
      .mockResolvedValueOnce([
        { a: "a", b: "b" },
        { a: "c", b: "d" },
      ]);
    expect(await findClusters("u1")).toEqual({ clusters: [] });
    expect(prisma.memory.findMany).not.toHaveBeenCalled();
  });

  it("scopes both queries to the org when one is given", async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce(rows("a", "b"))
      .mockResolvedValueOnce([{ a: "a", b: "b" }]);
    prisma.memory.findMany.mockResolvedValue([]);

    await findClusters("u1", "org-1", 0.9, 2);

    expect(sqlValues(0)).toEqual(["u1", "org-1"]);
    expect(sqlValues(1)).toEqual(
      expect.arrayContaining(["u1", "org-1", 0.9, ["a", "b"]]),
    );
  });
});

describe("compressCluster", () => {
  const mem = (over: Partial<Memory>) =>
    ({ content: "c", importance: "low", category: "fact", ...over }) as Memory;

  it("merges through the LLM, promotes importance and votes on the category", async () => {
    chat.mockResolvedValue("merged");
    const cluster = [
      mem({ content: "one", importance: "medium", category: "preference" }),
      mem({ content: "two", importance: "high", category: "fact" }),
      mem({ content: "three", importance: "low", category: "fact" }),
    ];

    expect(await compressCluster(cluster)).toEqual({
      content: "merged",
      importance: "high",
      category: "fact",
    });
    const [messages, opts] = chat.mock.calls[0];
    expect(messages[0].role).toBe("system");
    expect(messages[1].content).toContain("1. one\n2. two\n3. three");
    expect(opts).toEqual({ temperature: 0.2, max_tokens: 200 });
  });

  it("falls back to the first memory's text when the LLM fails", async () => {
    chat.mockRejectedValue(new Error("down"));
    const result = await compressCluster([
      mem({ content: "keep me", importance: "critical" }),
      mem({ content: "other" }),
    ]);
    expect(result).toMatchObject({
      content: "keep me",
      importance: "critical",
    });
  });

  it("defaults to medium when no importance is recognised", async () => {
    chat.mockResolvedValue("m");
    const result = await compressCluster([
      mem({ importance: "unknown" as Memory["importance"] }),
    ]);
    expect(result.importance).toBe("medium");
  });
});
