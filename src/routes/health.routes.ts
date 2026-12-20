import { Router, Request, Response } from "express";

const router = Router();

/* eslint-disable @typescript-eslint/no-require-imports */
const pkg = require("../../package.json") as { version: string; name: string };
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * @openapi
 * /v1/memories/health:
 *   get:
 *     summary: The API answers, for the memory UI's connection indicator
 *     description: >-
 *       No role needed, no database read, no Ollama call: answers even while the
 *       embedding model is loading. Returns the service name and version. The root
 *       /livez and /health routes stay for the k8s probes.
 *     tags: [Health]
 *     security: []
 *     responses:
 *       '200': { description: "status, name and version" }
 */
router.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok", name: pkg.name, version: pkg.version });
});

export default router;
