import "server-only";
import { after } from "next/server";
import { db } from "./db.ts";
import { createLogger, type Logger, stdoutSink } from "./log.ts";
import { PostgresLogSink } from "./log-store.ts";

const globalForLogs = globalThis as unknown as { reelplaneLogSink?: PostgresLogSink };

/**
 * Flushes after the response with `after()`, which keeps a Vercel function alive until the
 * write is done. Outside a request (module scope, scripts) it just starts the write.
 */
function afterResponse(task: () => Promise<void>): void {
  try {
    after(task);
  } catch {
    void task();
  }
}

/** One buffer per server process (survives Next dev hot reloads), shared by every service. */
function logSink(): PostgresLogSink {
  globalForLogs.reelplaneLogSink ??= new PostgresLogSink(db(), afterResponse);
  return globalForLogs.reelplaneLogSink;
}

/**
 * The production logger for `service` (`api`, `cron`, `web`): every entry to the log store,
 * warnings and errors also to stdout.
 */
export function serverLogger(service: string): Logger {
  return createLogger(service, [stdoutSink(), logSink()]);
}
