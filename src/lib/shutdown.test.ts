import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Server } from "node:http";
import type { Logger } from "pino";
import { installGracefulShutdown } from "./shutdown";

/**
 * Graceful shutdown: one pass per process however many signals arrive, the HTTP
 * server closes first, then each closer in order (a failing one does not stop the
 * rest), then exit 0; exit 1 when it has not finished within the timeout.
 */

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

let server: {
  close: ReturnType<typeof vi.fn>;
  closeIdleConnections: ReturnType<typeof vi.fn>;
};
let exit: ReturnType<typeof vi.spyOn>;
let signals: Record<string, () => void>;

beforeEach(() => {
  server = { close: vi.fn(), closeIdleConnections: vi.fn() };
  signals = {};
  vi.spyOn(process, "on").mockImplementation(((
    event: string,
    fn: () => void,
  ) => {
    signals[event] = fn;
    return process;
  }) as typeof process.on);
  exit = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as typeof process.exit);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const install = (
  closers = [] as Array<{ name: string; close: () => unknown }>,
) =>
  installGracefulShutdown({
    server: server as unknown as Server,
    logger,
    closers,
    timeoutMs: 10_000,
  });

describe("installGracefulShutdown", () => {
  it("listens for SIGTERM and SIGINT", () => {
    install();
    expect(Object.keys(signals)).toEqual(["SIGTERM", "SIGINT"]);
  });

  it("closes the server, then the closers in order, then exits 0", async () => {
    const order: string[] = [];
    install([
      { name: "db", close: () => order.push("db") },
      { name: "redis", close: async () => order.push("redis") },
    ]);
    signals.SIGTERM();
    expect(server.close).toHaveBeenCalledOnce();
    expect(server.closeIdleConnections).toHaveBeenCalledOnce();
    expect(order).toEqual([]);

    await server.close.mock.calls[0][0]();
    expect(order).toEqual(["db", "redis"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("keeps closing and still exits 0 when a closer fails", async () => {
    const after = vi.fn();
    install([
      { name: "db", close: () => Promise.reject(new Error("gone")) },
      { name: "redis", close: after },
    ]);
    signals.SIGINT();
    await server.close.mock.calls[0][0]();
    expect(after).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("handles only the first signal", () => {
    install();
    signals.SIGTERM();
    signals.SIGINT();
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("exits 1 when shutdown has not finished within the timeout", () => {
    vi.useFakeTimers();
    install();
    signals.SIGTERM();
    vi.advanceTimersByTime(9_999);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
