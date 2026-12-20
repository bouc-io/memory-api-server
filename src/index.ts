// .env first (local development only; the cluster sets real env vars): lib/tracing
// reads process.env when it loads, and the pg adapter in services/prisma.service reads
// DATABASE_URL when that module loads (Prisma 7 no longer loads .env on its own).
import "dotenv/config";
// Initialize OpenTelemetry before express is imported, so auto-instrumentation can
// patch http/express. No-op unless OTEL is configured. See lib/tracing.ts.
import "./lib/tracing";
import express, { Express, Request, Response } from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { logger } from "./lib/logger";
import { VectorService } from "./services/vector.service";
import { openApiSpec } from "./lib/swagger";
import { register as metricsRegister } from "./lib/promMetrics";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { assertVerificationConfigured } from "./lib/tokenVerifier";
import { installGracefulShutdown } from "./lib/shutdown";
import prisma from "./services/prisma.service";

// Routes
import memoryRoutes from "./routes/memory.routes";
import assignmentRoutes from "./routes/assignment.routes";
import promptRoutes from "./routes/prompt.routes";
import healthRoutes from "./routes/health.routes";

const app: Express = express();
const port = process.env.PORT || 3000;
// Middleware
app.use(helmet());
// No cors(): browsers reach this API only through api.<domain>, where the Istio
// VirtualService's corsPolicy answers CORS with an exact-origin allowlist. The
// package's default here was `Access-Control-Allow-Origin: *`.
app.use(express.json());

// Swagger UI needs inline script and styles that the default helmet CSP blocks, which
// renders a blank page (measured on apidocs-api-server). Relax the policy on the docs
// path only; every other response keeps the default set above.
const docsCsp = helmet.contentSecurityPolicy({
  directives: {
    ...helmet.contentSecurityPolicy.getDefaultDirectives(),
    "script-src": ["'self'", "'unsafe-inline'"],
    "style-src": ["'self'", "'unsafe-inline'", "https:"],
    "img-src": ["'self'", "data:", "https:"],
  },
});

// Interactive API docs. Served in every environment: exposure is gated at the edge
// (Istio + oauth2-proxy), not by NODE_ENV, and neither path is routed externally.
// /openapi.json is read in-mesh by apidocs-api-server, which aggregates every
// service's spec at api.<domain>/v1/api-docs.
app.use("/api-docs", docsCsp, swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.get("/openapi.json", (_req: Request, res: Response) => {
  res.json(openApiSpec);
});

// Prometheus metrics (scraped via the chart's prometheus.io/scrape annotation)
app.get("/metrics", async (_req: Request, res: Response) => {
  res.set("Content-Type", metricsRegister.contentType);
  res.end(await metricsRegister.metrics());
});

// Liveness: the process answers, nothing else. Ollama being down must not get the pod
// restarted (it already serves reads in degraded mode); that is what /health is for,
// as the readiness probe.
app.get("/livez", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" });
});

// Readiness: 503 until the embedding model is initialized.
app.get("/health", (req: Request, res: Response) => {
  const vectorMeta = VectorService.getMetadata();

  if (!vectorMeta.ready) {
    res.status(503).json({
      status: "unhealthy",
      reason: "Embedding model not initialized",
      model: vectorMeta.model,
    });
    return;
  }

  res.status(200).json({
    status: "ok",
    embedding_model: vectorMeta.model,
    embedding_dimension: vectorMeta.dimension,
  });
});

// API Routes
// Prompt registry (read-only, bouc.io staff roles only). Must be mounted BEFORE memoryRoutes: its
// routes are literal ("/prompts", "/promptset") and would otherwise be swallowed by
// memoryRoutes' "/:id", which would then hand a non-UUID to Prisma. Unmatched paths fall
// through to memoryRoutes.
// The UI's connection indicator: name and version, unguarded, no DB, no Ollama. Must
// be mounted BEFORE promptRoutes and memoryRoutes, for the same reason: memoryRoutes
// guards with router.use() and its "/:id" would take "health" as an id.
app.use("/v1/memories", healthRoutes);
app.use("/v1/memories", promptRoutes);
app.use("/v1/memories", memoryRoutes);
app.use("/v1/assignments", assignmentRoutes);

// 404 + global error handler (must be after all routes)
app.use(notFoundHandler);
app.use(errorHandler);

const VECTOR_RETRY_INTERVAL_MS = 30_000;

async function tryInitializeVectorService(): Promise<void> {
  try {
    const initStart = Date.now();
    await VectorService.initialize();
    logger.info(
      {
        duration_ms: Date.now() - initStart,
        embedding_model: VectorService.getMetadata().model,
        embedding_dimension: VectorService.getMetadata().dimension,
        component: "startup",
      },
      "VectorService initialized successfully",
    );
  } catch (error) {
    logger.warn(
      {
        error: error instanceof Error ? error.message : String(error),
        retry_in_ms: VECTOR_RETRY_INTERVAL_MS,
        component: "startup",
      },
      "Ollama unavailable — serving in degraded mode, retrying",
    );
    setTimeout(tryInitializeVectorService, VECTOR_RETRY_INTERVAL_MS);
  }
}

// Application Startup
async function startServer() {
  logger.info("Initializing application...");

  // Fail fast rather than starting a server that cannot verify a token. The only
  // alternatives for an unconfigured verifier are rejecting every request or
  // trusting every request, and the second one is the hole this closes.
  try {
    assertVerificationConfigured();
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        component: "startup",
      },
      "Refusing to start: token verification is not configured",
    );
    process.exit(1);
  }

  // Start accepting requests immediately — degraded mode until Ollama is ready
  const server = app.listen(port, () => {
    logger.info(
      { port, component: "startup" },
      `Server is running at http://localhost:${port}`,
    );
  });
  installGracefulShutdown({
    server,
    logger,
    closers: [{ name: "prisma", close: () => prisma.$disconnect() }],
  });

  await tryInitializeVectorService();
}

// Start the application
startServer();
