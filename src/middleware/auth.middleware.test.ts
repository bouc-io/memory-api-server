import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";

/**
 * Middleware-level tests for Phase 3. tokenVerifier is mocked, so these are
 * about what `authenticate` does with a verdict, not about the cryptography:
 * that is covered offline, end to end, in lib/tokenVerifier.test.ts.
 *
 * This middleware is mounted per route group rather than app-wide, so unlike the
 * other services a missing token is a 401 here and not a pass-through.
 */
const verifier = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
}));

vi.mock("../lib/tokenVerifier", () => verifier);

const makeReq = (headers: Record<string, string> = {}) =>
  ({ headers, path: "/v1/memories/search" }) as unknown as Request;

const makeRes = () => {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      res.headers[k] = v;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & typeof res;
};

const ok = (payload: Record<string, unknown>) => ({
  ok: true as const,
  payload,
  alg: "RS256",
});

describe("authenticate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("attaches req.user from verified claims", async () => {
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "piuser-1",
        sub: "a1b2",
        sid: "sess-9",
        azp: "memory-ui",
        org_id: "org-1",
        realm_access: { roles: ["bouc_user"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, makeRes(), next);

    expect(next).toHaveBeenCalledOnce();
    expect(req.user).toEqual({
      id: "piuser-1",
      orgId: "org-1",
      roles: ["bouc_user"],
      sub: "a1b2",
      sid: "sess-9",
      azp: "memory-ui",
    });
  });

  it("401s a token that does not verify, and sets no user", async () => {
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue({
      ok: false,
      reason: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
    });

    const req = makeReq({ authorization: "Bearer forged.token.here" });
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.headers["WWW-Authenticate"]).toBe(
      'Bearer error="invalid_token"',
    );
    expect(req.user).toBeUndefined();
  });

  it("IGNORES x-auth-request-org and x-auth-request-roles", async () => {
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({ preferred_username: "piuser-1" }),
    );

    const req = makeReq({
      authorization: "Bearer real.token.here",
      "x-auth-request-org": "org-attacker",
      "x-auth-request-roles": "bouc_admin",
    });

    await authenticate(req, makeRes(), vi.fn() as unknown as NextFunction);

    expect(req.user?.orgId).toBeNull();
    expect(req.user?.roles).toEqual([]);
  });

  it("falls back to sub for a token with no preferred_username", async () => {
    // Service-account / machine-to-machine tokens. Pre-existing behaviour, kept.
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue(ok({ sub: "svc-1" }));

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, makeRes(), next);

    expect(next).toHaveBeenCalledOnce();
    expect(req.user?.id).toBe("svc-1");
  });

  it("401s a verified token with neither preferred_username nor sub", async () => {
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue(ok({ azp: "memory-ui" }));

    const res = makeRes();
    await authenticate(
      makeReq({ authorization: "Bearer real.token.here" }),
      res,
      vi.fn() as unknown as NextFunction,
    );

    expect(res.statusCode).toBe(401);
  });

  it("401s with no Authorization header, without calling the verifier", async () => {
    const { authenticate } = await import("./auth.middleware");

    const res = makeRes();
    await authenticate(makeReq(), res, vi.fn() as unknown as NextFunction);

    expect(res.statusCode).toBe(401);
    expect(verifier.verifyAccessToken).not.toHaveBeenCalled();
  });

  it("401s a comma-joined Authorization header (Phase 13)", async () => {
    // The tolerance existed only for oauth2-proxy's pass_authorization_header,
    // off since 2026-11-07.
    const { authenticate } = await import("./auth.middleware");
    const res = makeRes();

    await authenticate(
      makeReq({ authorization: "Basic ignored, Bearer real.token.here" }),
      res,
      vi.fn() as unknown as NextFunction,
    );

    expect(res.statusCode).toBe(401);
    expect(verifier.verifyAccessToken).not.toHaveBeenCalled();
  });

  it("401s rather than 500s when verification throws", async () => {
    // Express 4 does not catch a rejected promise from middleware, so an
    // uncaught error here would hang the request instead of answering it.
    const { authenticate } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockRejectedValue(new Error("jwks exploded"));

    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    await authenticate(
      makeReq({ authorization: "Bearer real.token.here" }),
      res,
      next,
    );

    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("requireRoles still 403s a verified caller without the role", async () => {
    const { authenticate, requireRoles } = await import("./auth.middleware");
    verifier.verifyAccessToken.mockResolvedValue(
      ok({
        preferred_username: "piuser-1",
        realm_access: { roles: ["public_user"] },
      }),
    );

    const req = makeReq({ authorization: "Bearer real.token.here" });
    const res = makeRes();
    await authenticate(req, res, vi.fn() as unknown as NextFunction);

    requireRoles("bouc_admin")(req, res, vi.fn() as unknown as NextFunction);
    expect(res.statusCode).toBe(403);
  });
});
