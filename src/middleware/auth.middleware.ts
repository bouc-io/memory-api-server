import { Request, Response, NextFunction } from "express";
import { createComponentLogger } from "../lib/logger";
import { verifyAccessToken } from "../lib/tokenVerifier";
import { runWithLogIdentity } from "../lib/logContext";

const logger = createComponentLogger("auth");

// Extend Express Request type to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        orgId: string | null;
        roles: string[];
        /** `sub`: the stable Keycloak user id. `id` is the username, which can be renamed. */
        sub: string | null;
        /** `sid`: the SSO session this token belongs to. */
        sid: string | null;
        /** `azp`: the client that requested the token. */
        azp: string | null;
      };
    }
  }
}

const unauthorized = (res: Response, message: string): void => {
  res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
  res.status(401).json({ error: message });
};

/**
 * Verify the bearer token and attach the verified identity to the request.
 *
 * Phase 3: the token is VERIFIED, not decoded. Its signature, issuer, audience,
 * algorithm and expiry are checked against the realm JWKS before any claim is
 * trusted, and the `x-auth-request-org` / `x-auth-request-roles` fallbacks are
 * gone: an HTTP header carries no proof of who wrote it, and this service is
 * reachable in-mesh without passing oauth2-proxy at all.
 *
 * Unlike the other services this middleware is mounted per route group rather
 * than app-wide (see routes/*.routes.ts), so /health, /metrics and /openapi.json
 * are outside it and a missing token is a 401 here rather than a pass-through.
 */
export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    res.status(401).json({ error: "No authorization header provided" });
    return;
  }

  // Exactly `Bearer <token>`, scheme case-insensitive (RFC 7235 section 2.1).
  // The comma-joined tolerance is gone (Phase 13): it existed only for
  // oauth2-proxy's pass_authorization_header, off since 2026-11-07.
  const token = /^Bearer +(\S+)$/i.exec(authHeader.trim())?.[1];

  if (!token) {
    res.status(401).json({ error: "No bearer token found" });
    return;
  }

  try {
    const result = await verifyAccessToken(token);

    if (!result.ok) {
      logger.warn(
        {
          verify_reason: result.reason,
          iss: result.claimed?.iss,
          aud: result.claimed?.aud,
          azp: result.claimed?.azp,
          path: req.path,
        },
        "Rejected an unverifiable token",
      );
      unauthorized(res, "Invalid token");
      return;
    }

    const payload = result.payload as Record<string, unknown>;

    // Prefer preferred_username (Keycloak user tokens), fall back to sub
    // (service-account / machine-to-machine tokens).
    const username =
      typeof payload.preferred_username === "string"
        ? payload.preferred_username
        : typeof payload.sub === "string"
          ? payload.sub
          : null;

    if (!username) {
      unauthorized(res, "Token missing preferred_username and sub");
      return;
    }

    const realmAccess = payload.realm_access as
      | { roles?: unknown[] }
      | undefined
      | null;

    req.user = {
      id: username,
      orgId: typeof payload.org_id === "string" ? payload.org_id : null,
      roles: Array.isArray(realmAccess?.roles)
        ? realmAccess.roles.filter((r): r is string => typeof r === "string")
        : [],
      sub: typeof payload.sub === "string" ? payload.sub : null,
      sid: typeof payload.sid === "string" ? payload.sid : null,
      azp: typeof payload.azp === "string" ? payload.azp : null,
    };

    // Every line logged for the rest of this request carries user_id and org_id.
    runWithLogIdentity({ userId: req.user.id, orgId: req.user.orgId }, () =>
      next(),
    );
  } catch (error) {
    // Express 4 does not catch a rejected promise from middleware, so an error
    // escaping here would hang the request rather than answer it.
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Auth middleware error",
    );
    unauthorized(res, "Authentication failed");
  }
};

/**
 * Middleware: require at least one of the specified roles.
 * Pass no roles to require only a valid token (any authenticated user).
 * Must be used after `authenticate` so req.user is already set.
 */
export const requireRoles =
  (...allowed: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res
        .status(401)
        .json({ error: "No authorization header provided" });
    }
    const roles: string[] = req.user.roles || [];
    if (allowed.length > 0 && !roles.some((r) => allowed.includes(r))) {
      return res
        .status(403)
        .json({ error: "Forbidden: Insufficient permissions" });
    }
    next();
  };
