import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import express, { type Express } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The entrypoint builds the app and starts it on import, without exporting it,
 * so app.listen is intercepted to capture the app and keep the real port free.
 *
 * Startup: refuses to run without token verification, listens at once, and
 * retries the embedding model every 30s while serving in degraded mode.
 * The app, over a real socket: health (ready or not), OpenAPI, metrics, Swagger
 * UI, the staff-only prompt routes mounted ahead of the memory routes, the
 * AI-app role guard, schema validation through the error handler, and 404.
 */

const state = vi.hoisted(() => ({
  verificationOk: true,
  ready: false,
  app: null as unknown,
}));
const vector = vi.hoisted(() => ({
  initialize: vi.fn(),
  getMetadata: vi.fn(),
}));
const prisma = vi.hoisted(() => ({
  memory: { count: vi.fn(), groupBy: vi.fn() },
}));

vi.mock("./lib/tracing", () => ({}));
// Shutdown has its own tests (lib/shutdown.test.ts); here it must not register
// process signal handlers on every boot.
const shutdown = vi.hoisted(() => ({ installGracefulShutdown: vi.fn() }));
vi.mock("./lib/shutdown", () => shutdown);
vi.mock("dotenv/config", () => ({}));
vi.mock("./services/prisma.service", () => ({ default: prisma }));
vi.mock("./services/vector.service", () => ({
  VectorService: vector,
  EMBEDDING_MODEL: "embed-model",
}));
vi.mock("./lib/tokenVerifier", () => ({
  assertVerificationConfigured: () => {
    if (!state.verificationOk) throw new Error("OIDC_ISSUER is required");
  },
  // The token is the caller's single realm role.
  verifyAccessToken: async (token: string) => ({
    ok: true,
    alg: "RS256",
    payload: {
      preferred_username: `${token}-user`,
      org_id: "org-1",
      realm_access: { roles: [token] },
    },
  }),
}));

const listen = vi
  .spyOn(express.application, "listen")
  .mockImplementation(function (this: Express, ...args: unknown[]) {
    state.app = this;
    const cb = args.find((a) => typeof a === "function") as () => void;
    cb?.();
    return {} as Server;
  });

let exit: ReturnType<typeof vi.spyOn>;

async function boot(): Promise<Express> {
  vi.resetModules();
  state.app = null;
  // startServer runs synchronously up to its first await: by the time the
  // import resolves, listen and the first initialize() have been called.
  await import("./index");
  expect(listen).toHaveBeenCalled();
  return state.app as Express;
}

beforeEach(() => {
  state.verificationOk = true;
  state.ready = false;
  listen.mockClear();
  vector.initialize.mockReset().mockResolvedValue(undefined);
  vector.getMetadata.mockReset().mockImplementation(() => ({
    model: "embed-model",
    dimension: 768,
    ready: state.ready,
  }));
  exit = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as typeof process.exit);
});
afterEach(() => {
  exit.mockRestore();
  vi.useRealTimers();
});

describe("startup", () => {
  it("exits with 1 when token verification is not configured", async () => {
    state.verificationOk = false;
    await boot();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("listens and initializes the embedding model", async () => {
    await boot();
    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.installGracefulShutdown).toHaveBeenCalledWith(
      expect.objectContaining({
        closers: [expect.objectContaining({ name: "prisma" })],
      }),
    );
    expect(vector.initialize).toHaveBeenCalledTimes(1);
  });

  it("retries the embedding model every 30s until it answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vector.initialize
      .mockRejectedValueOnce(new Error("ollama down"))
      .mockRejectedValueOnce("still down")
      .mockResolvedValueOnce(undefined);

    await boot();
    expect(vector.initialize).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(vector.initialize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(vector.initialize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vector.initialize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vector.initialize).toHaveBeenCalledTimes(3);
  });
});

describe("app", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = await boot();
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  const hit = (
    path: string,
    {
      token,
      method = "GET",
      body,
    }: { token?: string; method?: string; body?: unknown } = {},
  ) =>
    fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  it("answers liveness while the embedding model is not ready", async () => {
    const res = await hit("/livez");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("reports 503 until the embedding model is ready, then 200", async () => {
    let res = await hit("/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "unhealthy" });

    state.ready = true;
    res = await hit("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      embedding_model: "embed-model",
      embedding_dimension: 768,
    });
  });

  it("answers /v1/memories/health without a token while the model is not ready", async () => {
    const res = await hit("/v1/memories/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      name: "memory-api-server",
      version: expect.any(String),
    });
    // The guarded memory router still answers for an id-shaped path.
    expect(
      (await hit("/v1/memories/3f1c2a9e-7b4d-4e8a-9c2f-1a2b3c4d5e6f")).status,
    ).toBe(401);
  });

  it("serves the OpenAPI spec, Swagger UI and metrics without a token", async () => {
    const spec = await hit("/openapi.json");
    expect(spec.status).toBe(200);
    expect(await spec.json()).toHaveProperty("openapi");

    const ui = await hit("/api-docs/");
    expect(ui.status).toBe(200);
    expect(ui.headers.get("content-type")).toMatch(/html/);

    const metrics = await hit("/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toMatch(/text\/plain/);
  });

  it.each([
    ["no token", undefined, 401],
    ["a customer role", "org_user", 403],
    ["a staff role", "bouc_engineer", 200],
  ])("guards the prompt registry: %s", async (_c, token, status) => {
    expect((await hit("/v1/memories/promptset", { token })).status).toBe(
      status,
    );
  });

  it("guards the memory routes with the AI-app roles", async () => {
    expect((await hit("/v1/memories/stats")).status).toBe(401);
    expect(
      (await hit("/v1/memories/stats", { token: "bouc_finance" })).status,
    ).toBe(403);

    prisma.memory.count.mockResolvedValue(0);
    prisma.memory.groupBy.mockResolvedValue([]);
    expect(
      (await hit("/v1/memories/stats", { token: "org_user" })).status,
    ).toBe(200);
  });

  it("turns a schema violation into a 400 through the error handler", async () => {
    const res = await hit("/v1/assignments/a1/memories/retrieve", {
      token: "org_user",
      method: "POST",
      body: { limit: -1 },
    });
    expect(res.status).toBe(400);
  });

  it("wires the assignment settings route (not implemented)", async () => {
    const res = await hit("/v1/assignments/a1/settings", {
      token: "org_user",
      method: "PATCH",
      body: {},
    });
    expect(res.status).toBe(501);
  });

  it("answers 404 for an unknown path", async () => {
    expect((await hit("/nope")).status).toBe(404);
  });
});
