import type { Server } from "node:http";
import type { Logger } from "pino";

export interface ShutdownOptions {
  server: Server;
  logger: Logger;
  /** Closed in order once the HTTP server has stopped (database pool, clients). */
  closers?: Array<{ name: string; close: () => Promise<unknown> | unknown }>;
  /** Forced exit. Must stay below terminationGracePeriodSeconds minus the preStop sleep. */
  timeoutMs?: number;
}

/**
 * On SIGTERM/SIGINT: stop accepting connections, let in-flight requests finish, run
 * the closers, then exit 0. If that takes longer than timeoutMs, exit 1 rather than
 * wait for the kubelet's SIGKILL. node must be PID 1 in its container (the Dockerfile
 * execs it) for SIGTERM to reach this at all.
 */
export function installGracefulShutdown({
  server,
  logger,
  closers = [],
  timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000,
}: ShutdownOptions): (signal: string) => void {
  let shuttingDown = false;

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ component: "shutdown", signal }, "Shutting down gracefully");

    const timer = setTimeout(() => {
      logger.error(
        { component: "shutdown", timeout_ms: timeoutMs },
        "Forced shutdown after timeout",
      );
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    server.close(async () => {
      logger.info({ component: "shutdown" }, "HTTP server closed");
      for (const { name, close } of closers) {
        try {
          await close();
        } catch (err) {
          logger.warn(
            {
              component: "shutdown",
              closer: name,
              err: (err as Error).message,
            },
            "Close failed during shutdown",
          );
        }
      }
      process.exit(0);
    });
    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    server.closeIdleConnections();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  return shutdown;
}
