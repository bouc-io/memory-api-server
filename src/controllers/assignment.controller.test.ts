import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Tiered retrieval: every critical memory first, then high-importance memories
 * above the strict semantic threshold, then medium/low memories re-ranked by
 * similarity x importance x recency to fill what is left. Retrieved memories
 * get their access counters bumped, and a failure there is not fatal.
 */

const { mockPrisma, fakeReq, recordingRes, USER } = await vi.hoisted(
  () => import("../test/helpers"),
);
const prisma = vi.hoisted(() =>
  mockPrisma({ memory: ["findMany", "updateMany"] }),
);
const generateEmbedding = vi.hoisted(() => vi.fn());

vi.mock("../services/prisma.service", () => ({ default: prisma }));
vi.mock("../services/vector.service", () => ({
  VectorService: { generateEmbedding },
}));

const { AssignmentController: C } = await import("./assignment.controller");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(
  handler: Handler,
  body: unknown = {},
  user: unknown = USER,
) {
  const r = recordingRes();
  await handler(fakeReq({ body, user, params: { id: "a1" } }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];
const sqlOf = (i: number) =>
  prisma.$queryRaw.mock.calls[i][0] as { sql: string; values: unknown[] };

const NOW = new Date("2026-12-01T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const critical = (id: string) => ({
  id,
  content: id,
  category: "fact",
  importance: "critical",
});
const row = (
  id: string,
  importance: string,
  confidence: number,
  ageDays = 0,
) => ({
  id,
  content: id,
  category: "fact",
  importance,
  confidence,
  created_at: daysAgo(ageDays),
  last_accessed_at: null,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const fn of [
    prisma.memory.findMany,
    prisma.memory.updateMany,
    prisma.$queryRaw,
    generateEmbedding,
  ]) {
    fn.mockReset();
  }
  generateEmbedding.mockResolvedValue([0.1, 0.2]);
  prisma.memory.updateMany.mockResolvedValue({ count: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("updateSettings", () => {
  it("is not implemented", async () => {
    expect(statusOf(await call(C.updateSettings))).toBe(501);
  });
});

describe("retrieveMemories", () => {
  it("answers 401 without a verified user", async () => {
    expect(statusOf(await call(C.retrieveMemories, {}, null))).toBe(401);
  });

  it("returns only critical memories when there is no query", async () => {
    prisma.memory.findMany.mockResolvedValue([critical("c1")]);

    const r = await call(C.retrieveMemories);

    expect(prisma.memory.findMany).toHaveBeenCalledWith({
      where: {
        userId: "piuser-1",
        importance: "critical",
        isActive: true,
        orgId: "org-1",
      },
    });
    expect(generateEmbedding).not.toHaveBeenCalled();
    expect(bodyOf(r)).toEqual({
      memories: [{ ...critical("c1"), confidence: 1 }],
      total: 1,
      breakdown: { critical: 1, high: 0, fill: 0 },
    });
  });

  it("skips the semantic tiers when critical memories fill the limit", async () => {
    prisma.memory.findMany.mockResolvedValue([critical("c1"), critical("c2")]);
    await call(C.retrieveMemories, { query: "q", limit: 2 });
    expect(generateEmbedding).not.toHaveBeenCalled();
  });

  it("fills critical, then high, then composite-ranked medium/low", async () => {
    prisma.memory.findMany.mockResolvedValue([critical("c1")]);
    prisma.$queryRaw
      .mockResolvedValueOnce([
        {
          id: "h1",
          content: "h1",
          category: "fact",
          importance: "high",
          confidence: 0.9,
        },
      ])
      .mockResolvedValueOnce([
        // Most similar, but old: decays below the recent medium one.
        row("old-medium", "medium", 0.95, 120),
        row("new-medium", "medium", 0.8, 0),
        row("new-low", "low", 0.8, 0),
        row("odd", "unknown", 0.1, 0),
      ]);

    const r = await call(C.retrieveMemories, { query: "coffee", limit: 4 });

    expect(generateEmbedding).toHaveBeenCalledWith("coffee");
    const high = sqlOf(0);
    expect(high.values).toEqual(
      expect.arrayContaining([
        "[0.1,0.2]",
        "piuser-1",
        "org-1",
        ["c1"],
        0.85,
        3,
      ]),
    );
    const fill = sqlOf(1);
    // Two fill slots, so a candidate pool of 8; the used ids are excluded.
    expect(fill.values).toEqual(expect.arrayContaining([["c1", "h1"], 8]));

    const body = bodyOf(r);
    expect(body.memories.map((m: { id: string }) => m.id)).toEqual([
      "c1",
      "h1",
      "new-medium",
      "new-low",
    ]);
    expect(body.breakdown).toEqual({ critical: 1, high: 1, fill: 2 });
    expect(body.memories[2]).not.toHaveProperty("created_at");
    expect(prisma.memory.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["c1", "h1", "new-medium", "new-low"] } },
      data: { accessCount: { increment: 1 }, lastAccessedAt: NOW },
    });
  });

  it("skips the fill tier when high memories take every slot, and caps the limit at 50", async () => {
    prisma.memory.findMany.mockResolvedValue([]);
    const highs = Array.from({ length: 50 }, (_, i) => ({
      id: `h${i}`,
      content: "",
      category: "fact",
      importance: "high",
      confidence: 0.9,
    }));
    prisma.$queryRaw.mockResolvedValueOnce(highs);

    const r = await call(C.retrieveMemories, { query: "q", limit: 500 });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(sqlOf(0).values).toContain(50);
    expect(bodyOf(r).total).toBe(50);
  });

  it("drops the org filter for a caller without an org, and touches nothing when empty", async () => {
    prisma.memory.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const r = await call(
      C.retrieveMemories,
      { query: "q" },
      { ...USER, orgId: null },
    );

    expect(prisma.memory.findMany.mock.calls[0][0].where).not.toHaveProperty(
      "orgId",
    );
    expect(sqlOf(0).values).not.toContain("org-1");
    expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    expect(bodyOf(r).total).toBe(0);
  });

  it.each([[new Error("locked")], ["locked"]])(
    "still answers when access tracking fails (%s)",
    async (err) => {
      prisma.memory.findMany.mockResolvedValue([critical("c1")]);
      prisma.memory.updateMany.mockRejectedValue(err);
      const r = await call(C.retrieveMemories);
      expect(statusOf(r)).toBeUndefined();
      expect(bodyOf(r).total).toBe(1);
    },
  );

  it.each([[new Error("db")], ["db"]])(
    "answers 500 when retrieval fails (%s)",
    async (err) => {
      prisma.memory.findMany.mockRejectedValue(err);
      expect(statusOf(await call(C.retrieveMemories))).toBe(500);
    },
  );
});
