import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Memory CRUD and retrieval: user (and org) scoping on every read, the
 * embedding-service guard on writes, write-time semantic dedup, feedback
 * tiering, semantic search, and cluster compression (dry run, success, and a
 * failed cluster that must not stop the others).
 */

const { mockPrisma, fakeReq, recordingRes, USER } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    memory: [
      "count",
      "groupBy",
      "findMany",
      "findUnique",
      "findFirst",
      "create",
      "update",
      "updateMany",
      "delete",
    ],
    memoryExtraction: ["create", "update"],
    memoryRelation: ["createMany"],
  }),
);
const vector = vi.hoisted(() => ({
  isReady: vi.fn(),
  generateEmbedding: vi.fn(),
}));
const summarization = vi.hoisted(() => ({
  findClusters: vi.fn(),
  compressCluster: vi.fn(),
}));

vi.mock("../services/prisma.service", () => ({ default: prisma }));
vi.mock("../services/vector.service", () => ({
  VectorService: vector,
  EMBEDDING_MODEL: "embed-model",
}));
vi.mock("../services/llm.service", () => ({
  SUMMARIZATION_MODEL: "sum-model",
}));
vi.mock("../services/summarization.service", () => summarization);

const { MemoryController: C } = await import("./memory.controller");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(
  handler: Handler,
  over: Record<string, unknown> = {},
  user: typeof USER | undefined | null = USER,
) {
  const r = recordingRes();
  const req = fakeReq({
    params: { id: "m-1" },
    headers: { authorization: "Bearer user-tok" },
    ...over,
  }) as Request & { user?: typeof USER };
  if (user) req.user = { ...user };
  await handler(req, r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const T = new Date("2026-01-01T00:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "m-1",
  content: "likes tea",
  category: "preference",
  importance: "medium",
  tags: [{ tag: "drinks" }],
  createdAt: T,
  updatedAt: T,
  accessCount: 2,
  lastAccessedAt: null,
  source: "manual",
  isActive: true,
  metadata: {},
  embeddingModel: "embed-model",
  distillationModel: null,
  helpfulCount: 0,
  unhelpfulCount: 0,
  ...over,
});
/** The SQL text of a tagged-template or Prisma.sql call, for assertions. */
const sqlOf = (call: unknown[]) => {
  const first = call[0] as { strings?: string[] } | string[];
  return (Array.isArray(first) ? first : (first.strings ?? [])).join("?");
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of [
    ...Object.values(vector),
    ...Object.values(summarization),
    prisma.$queryRaw,
  ])
    fn.mockReset();
  vector.isReady.mockReturnValue(true);
  vector.generateEmbedding.mockResolvedValue([0.1, 0.2]);
});

describe("getStats", () => {
  it("counts the caller's memories by state, category, importance and source", async () => {
    prisma.memory.count.mockResolvedValueOnce(5).mockResolvedValueOnce(3);
    prisma.memory.groupBy
      .mockResolvedValueOnce([{ category: "fact", _count: { category: 5 } }])
      .mockResolvedValueOnce([
        { importance: "high", _count: { importance: 5 } },
      ])
      .mockResolvedValueOnce([{ source: "manual", _count: { source: 5 } }]);

    const r = await call(C.getStats);

    expect(prisma.memory.count.mock.calls[0][0]).toEqual({
      where: { userId: "piuser-1" },
    });
    expect(bodyOf(r)).toEqual({
      total_memories: 5,
      active_memories: 3,
      inactive_memories: 2,
      by_category: { fact: 5 },
      by_importance: { high: 5 },
      by_source: { manual: 5 },
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.memory.count.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(C.getStats))).toBe(500);
  });
});

describe("listMemories", () => {
  it("scopes to the user and org, applies every filter, and paginates", async () => {
    prisma.memory.findMany.mockResolvedValue([row()]);
    prisma.memory.count.mockResolvedValue(1);

    const r = await call(C.listMemories, {
      query: {
        category: "fact",
        importance: "high",
        source: "inferred",
        tags: "a,b",
        search: "tea",
        limit: "5",
        offset: "10",
      },
    });

    const args = prisma.memory.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      userId: "piuser-1",
      orgId: "org-1",
      category: "fact",
      importance: "high",
      source: "inferred",
      tags: { some: { tag: { in: ["a", "b"] } } },
      content: { contains: "tea", mode: "insensitive" },
    });
    expect(args).toMatchObject({ take: 5, skip: 10 });
    expect(bodyOf(r)).toEqual({
      data: [
        expect.objectContaining({
          memory_id: "m-1",
          tags: ["drinks"],
          embedding_model: "embed-model",
        }),
      ],
      pagination: { limit: 5, offset: 10, total: 1 },
    });
  });

  it("defaults the page and skips the org filter without an org", async () => {
    prisma.memory.findMany.mockResolvedValue([]);
    prisma.memory.count.mockResolvedValue(0);
    const r = await call(C.listMemories, {}, { ...USER, orgId: null });
    expect(prisma.memory.findMany.mock.calls[0][0]).toMatchObject({
      where: { userId: "piuser-1" },
      take: 50,
      skip: 0,
    });
    expect(bodyOf(r).pagination).toEqual({ limit: 50, offset: 0, total: 0 });
  });

  it("answers 500 on a database error", async () => {
    prisma.memory.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(C.listMemories))).toBe(500);
  });
});

describe("getMemory", () => {
  it("returns the caller's memory with its details", async () => {
    prisma.memory.findUnique.mockResolvedValue(row({ metadata: { k: 1 } }));
    const r = await call(C.getMemory);
    expect(prisma.memory.findUnique).toHaveBeenCalledWith({
      where: { id: "m-1", userId: "piuser-1" },
      include: { tags: true },
    });
    expect(bodyOf(r)).toMatchObject({
      memory_id: "m-1",
      is_active: true,
      metadata: { k: 1 },
    });
  });

  it("answers 404 for a missing or foreign memory, 500 on error", async () => {
    prisma.memory.findUnique.mockResolvedValueOnce(null);
    expect(statusOf(await call(C.getMemory))).toBe(404);
    prisma.memory.findUnique.mockRejectedValueOnce(new Error("db"));
    expect(statusOf(await call(C.getMemory))).toBe(500);
  });
});

describe("createMemory", () => {
  const BODY = {
    content: "likes tea",
    category: "preference",
    importance: "medium",
    tags: ["drinks"],
  };

  it("answers 401 without a user", async () => {
    expect(statusOf(await call(C.createMemory, { body: BODY }, null))).toBe(
      401,
    );
  });

  it("answers 503 when the embedding service is down", async () => {
    vector.isReady.mockReturnValue(false);
    const r = await call(C.createMemory, { body: BODY });
    expect(statusOf(r)).toBe(503);
    expect(vector.generateEmbedding).not.toHaveBeenCalled();
  });

  it("returns the existing memory for a near-duplicate", async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: "m-old", content: "likes tea", similarity: 0.97 },
    ]);
    const r = await call(C.createMemory, { body: BODY });

    expect(vector.generateEmbedding).toHaveBeenCalledWith(
      "likes tea",
      "user-tok",
    );
    expect(statusOf(r)).toBe(200);
    expect(bodyOf(r)).toEqual({
      memory_id: "m-old",
      deduplicated: true,
      similarity: 0.97,
      content: "likes tea",
    });
    expect(prisma.memory.create).not.toHaveBeenCalled();
  });

  it("creates the memory and writes its embedding when nothing is close enough", async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: "m-old", content: "x", similarity: 0.5 },
    ]);
    prisma.memory.create.mockResolvedValue(row({ id: "m-new" }));

    const r = await call(C.createMemory, {
      body: {
        ...BODY,
        metadata: { from: "chat" },
        distillation_model: "d",
        memory_type: "raw",
        session_shared: "true",
      },
    });

    expect(prisma.memory.create.mock.calls[0][0].data).toEqual({
      content: "likes tea",
      category: "preference",
      importance: "medium",
      source: "manual",
      userId: "piuser-1",
      orgId: "org-1",
      metadata: { from: "chat" },
      embeddingModel: "embed-model",
      distillationModel: "d",
      memoryType: "raw",
      sessionShared: true,
      tags: { create: [{ tag: "drinks" }] },
    });
    expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toContain(
      "UPDATE memories SET embedding",
    );
    expect(prisma.$executeRaw.mock.calls[0]).toContain("[0.1,0.2]");
    // Row and embedding are written in one transaction.
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(statusOf(r)).toBe(201);
    expect(bodyOf(r)).toMatchObject({ memory_id: "m-new", tags: ["drinks"] });
  });

  it("skips dedup without a category and applies defaults", async () => {
    prisma.memory.create.mockResolvedValue(row());
    await call(
      C.createMemory,
      { body: { content: "x", source: "inferred" } },
      { ...USER, orgId: null },
    );
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.memory.create.mock.calls[0][0].data).toMatchObject({
      source: "inferred",
      orgId: null,
      metadata: {},
      distillationModel: null,
      memoryType: "distilled",
      sessionShared: false,
      tags: { create: [] },
    });
  });

  it("answers 500 when embedding fails", async () => {
    vector.generateEmbedding.mockRejectedValue(new Error("ollama"));
    expect(statusOf(await call(C.createMemory, { body: BODY }))).toBe(500);
  });
});

describe("submitFeedback", () => {
  it("answers 401 without a user, 404 for a foreign memory", async () => {
    expect(statusOf(await call(C.submitFeedback, {}, null))).toBe(401);
    prisma.memory.findFirst.mockResolvedValue(null);
    const r = await call(C.submitFeedback, { body: { rating: "helpful" } });
    expect(prisma.memory.findFirst).toHaveBeenCalledWith({
      where: { id: "m-1", userId: "piuser-1" },
    });
    expect(statusOf(r)).toBe(404);
  });

  it.each([
    [
      "helpful",
      "medium",
      { helpfulCount: { increment: 1 }, importance: "high" },
    ],
    [
      "helpful",
      "critical",
      { helpfulCount: { increment: 1 }, importance: "critical" },
    ],
    [
      "helpful",
      "bogus",
      { helpfulCount: { increment: 1 }, importance: "medium" },
    ],
    [
      "unhelpful",
      "medium",
      { unhelpfulCount: { increment: 1 }, importance: "low" },
    ],
    [
      "unhelpful",
      "low",
      { unhelpfulCount: { increment: 1 }, importance: "low" },
    ],
    ["wrong", "high", { unhelpfulCount: { increment: 1 }, isActive: false }],
  ])("records %s on a %s memory", async (rating, importance, data) => {
    prisma.memory.findFirst.mockResolvedValue(row({ importance }));
    prisma.memory.update.mockResolvedValue(row({ importance: "x" }));
    const r = await call(C.submitFeedback, { body: { rating } });
    expect(prisma.memory.update).toHaveBeenCalledWith({
      where: { id: "m-1" },
      data,
    });
    expect(bodyOf(r)).toMatchObject({ memory_id: "m-1", rating });
  });

  it("answers 500 on a database error", async () => {
    prisma.memory.findFirst.mockRejectedValue(new Error("db"));
    expect(
      statusOf(await call(C.submitFeedback, { body: { rating: "wrong" } })),
    ).toBe(500);
  });
});

describe("updateMemory", () => {
  it("refuses a content change while the embedding service is down", async () => {
    vector.isReady.mockReturnValue(false);
    const r = await call(C.updateMemory, { body: { content: "new" } });
    expect(statusOf(r)).toBe(503);
    expect(prisma.memory.update).not.toHaveBeenCalled();
  });

  it("updates metadata fields and replaces tags without re-embedding", async () => {
    vector.isReady.mockReturnValue(false);
    prisma.memory.update.mockResolvedValue(row({ importance: "high" }));
    const r = await call(C.updateMemory, {
      body: {
        category: "fact",
        importance: "high",
        is_active: false,
        tags: ["x"],
      },
    });
    expect(prisma.memory.update).toHaveBeenCalledWith({
      where: { id: "m-1", userId: "piuser-1" },
      data: {
        category: "fact",
        importance: "high",
        isActive: false,
        tags: { deleteMany: {}, create: [{ tag: "x" }] },
      },
      include: { tags: true },
    });
    expect(vector.generateEmbedding).not.toHaveBeenCalled();
    expect(bodyOf(r)).toMatchObject({ importance: "high" });
  });

  it("re-embeds changed content and reports the new embedding model", async () => {
    prisma.memory.update
      .mockResolvedValueOnce(row({ content: "new", embeddingModel: "old" }))
      .mockResolvedValueOnce(row({ content: "new" }));
    const r = await call(C.updateMemory, { body: { content: "new" } });

    expect(vector.generateEmbedding).toHaveBeenCalledWith("new", "user-tok");
    // Embedded before any write, then row and embedding in one transaction.
    expect(vector.generateEmbedding.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.memory.update.mock.invocationCallOrder[0],
    );
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.$executeRaw).toHaveBeenCalledOnce();
    expect(prisma.memory.update.mock.calls[1][0]).toMatchObject({
      data: { embeddingModel: "embed-model" },
    });
    expect(bodyOf(r)).toMatchObject({
      content: "new",
      embedding_model: "embed-model",
    });
  });

  it("answers 500 on a database error", async () => {
    prisma.memory.update.mockRejectedValue(new Error("P2025"));
    expect(statusOf(await call(C.updateMemory, { body: {} }))).toBe(500);
  });
});

describe("deleteMemory", () => {
  const ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const del = () => call(C.deleteMemory, { params: { id: ID } });

  it("deletes the caller's memory", async () => {
    const r = await del();
    expect(prisma.memory.delete).toHaveBeenCalledWith({
      where: { id: ID, userId: "piuser-1" },
    });
    expect(bodyOf(r)).toEqual({
      success: true,
      memory_id: ID,
      deleted_at: expect.any(String),
    });
  });

  it("answers 400 for an id that is not a UUID, without touching the database", async () => {
    const r = await call(C.deleteMemory, { params: { id: "m-1" } });
    expect(statusOf(r)).toBe(400);
    expect(prisma.memory.delete).not.toHaveBeenCalled();
  });

  it("answers 404 when the memory does not exist or is not the caller's", async () => {
    prisma.memory.delete.mockRejectedValue(
      Object.assign(new Error("not found"), { code: "P2025" }),
    );
    expect(statusOf(await del())).toBe(404);
  });

  it("answers 500 when the delete fails otherwise", async () => {
    prisma.memory.delete.mockRejectedValue(new Error("db down"));
    expect(statusOf(await del())).toBe(500);
  });
});

describe("searchMemories", () => {
  it("answers 503 when the embedding service is down", async () => {
    vector.isReady.mockReturnValue(false);
    expect(
      statusOf(await call(C.searchMemories, { body: { query: "q" } })),
    ).toBe(503);
  });

  it("ranks by vector similarity within the user and org, with defaults filled", async () => {
    prisma.$queryRaw.mockResolvedValue([
      {
        id: "m-1",
        content: "c",
        category: "fact",
        memory_type: "raw",
        session_shared: true,
        relevance_score: 0.9,
      },
      { id: "m-2", content: "d", category: "fact", relevance_score: 0.8 },
    ]);
    const r = await call(C.searchMemories, {
      body: { query: "tea?", limit: 3, min_relevance: 0.5 },
    });

    const sql = prisma.$queryRaw.mock.calls[0][0] as {
      strings: string[];
      values: unknown[];
    };
    expect(sql.values).toEqual(
      expect.arrayContaining([
        "[0.1,0.2]",
        0.5,
        "piuser-1",
        "org-1",
        3,
        "embed-model",
      ]),
    );
    // Only active memories from the current model; nearest-k first, threshold after.
    const text = sql.strings.join("?");
    expect(text).toContain("is_active = true");
    expect(text).toContain("embedding_model = ?");
    expect(text).toContain("AS MATERIALIZED");
    expect(text.indexOf("LIMIT")).toBeLessThan(text.indexOf("1 - distance >"));
    expect(bodyOf(r).results).toEqual([
      {
        memory_id: "m-1",
        content: "c",
        category: "fact",
        memory_type: "raw",
        session_shared: true,
        relevance_score: 0.9,
      },
      {
        memory_id: "m-2",
        content: "d",
        category: "fact",
        memory_type: "distilled",
        session_shared: false,
        relevance_score: 0.8,
      },
    ]);
  });

  it("omits the org filter without an org", async () => {
    prisma.$queryRaw.mockResolvedValue([]);
    await call(
      C.searchMemories,
      { body: { query: "q" } },
      { ...USER, orgId: null },
    );
    const sql = prisma.$queryRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).not.toContain("org-1");
    expect(sql.values).toEqual(expect.arrayContaining([0.7, 10]));
  });

  it("answers 500 when the query fails", async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("db"));
    expect(
      statusOf(await call(C.searchMemories, { body: { query: "q" } })),
    ).toBe(500);
  });
});

describe("compressMemories", () => {
  const cluster = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${prefix}-${i}`,
      content: `${prefix} memory ${i} `.repeat(20),
    }));

  it("answers 401 without a user and 503 without embeddings", async () => {
    expect(statusOf(await call(C.compressMemories, {}, null))).toBe(401);
    vector.isReady.mockReturnValue(false);
    expect(statusOf(await call(C.compressMemories))).toBe(503);
  });

  it("previews clusters on a dry run without writing", async () => {
    summarization.findClusters.mockResolvedValue({
      clusters: [cluster(3, "a")],
    });
    const r = await call(C.compressMemories, {
      body: { dry_run: true, min_cluster_size: 2 },
    });

    expect(summarization.findClusters).toHaveBeenCalledWith(
      "piuser-1",
      "org-1",
      0.9,
      2,
    );
    expect(bodyOf(r)).toMatchObject({
      clusters_found: 1,
      clusters_compressed: 0,
      dry_run: true,
      preview: [{ size: 3, samples: [expect.any(String), expect.any(String)] }],
    });
    expect(bodyOf(r).preview[0].samples[0]).toHaveLength(100);
    expect(prisma.memoryExtraction.create).not.toHaveBeenCalled();
  });

  it("reports nothing to do when there are no clusters", async () => {
    summarization.findClusters.mockResolvedValue({ clusters: [] });
    const r = await call(C.compressMemories, {}, { ...USER, orgId: null });
    expect(summarization.findClusters).toHaveBeenCalledWith(
      "piuser-1",
      null,
      0.9,
      3,
    );
    expect(bodyOf(r)).toMatchObject({ clusters_found: 0, dry_run: true });
  });

  it("merges each cluster, deactivates its sources, and survives a failed cluster", async () => {
    const good = cluster(2, "g");
    const bad = cluster(3, "b");
    summarization.findClusters.mockResolvedValue({ clusters: [good, bad] });
    prisma.memoryExtraction.create
      .mockResolvedValueOnce({ id: "x-1" })
      .mockResolvedValueOnce({ id: "x-2" });
    summarization.compressCluster
      .mockResolvedValueOnce({
        content: "merged",
        category: "fact",
        importance: "high",
      })
      .mockRejectedValueOnce(new Error("llm"));
    prisma.memory.create.mockResolvedValue({ id: "m-merged" });

    const r = await call(C.compressMemories);

    expect(prisma.memory.create.mock.calls[0][0].data).toMatchObject({
      content: "merged",
      source: "inferred",
      embeddingModel: "embed-model",
      distillationModel: "sum-model",
    });
    expect(vector.generateEmbedding).toHaveBeenCalledWith("merged", "user-tok");
    // One transaction per merged cluster; the failed cluster never opened one.
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.memory.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["g-0", "g-1"] } },
      data: { isActive: false },
    });
    expect(prisma.memoryRelation.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({
        sourceMemoryId: "m-merged",
        targetMemoryId: "g-0",
        relationType: "supersedes",
      }),
      expect.objectContaining({ targetMemoryId: "g-1" }),
    ]);
    expect(
      prisma.memoryExtraction.update.mock.calls.map(([a]) => [
        a.where.id,
        a.data.status,
      ]),
    ).toEqual([
      ["x-1", "completed"],
      ["x-2", "failed"],
    ]);
    expect(bodyOf(r)).toEqual({
      clusters_found: 2,
      clusters_compressed: 1,
      memories_deactivated: 2,
      dry_run: false,
    });
  });

  it("answers 500 when clustering fails", async () => {
    summarization.findClusters.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(C.compressMemories))).toBe(500);
  });
});
