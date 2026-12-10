import { pruneLogs, runCleanup, sweepGarbage } from "@reelplane/db";
import { logRequest } from "@/lib/server/api-route.ts";
import { cronAuthError } from "@/lib/server/cron.ts";
import { type Logger, requestIdFor } from "@/lib/server/log.ts";
import { serverLogger } from "@/lib/server/logger.ts";
import { appDeps } from "@/lib/server/routes.ts";

export const dynamic = "force-dynamic";
/** Vercel Hobby functions may run up to 60 s; the sweep stops well before that. */
export const maxDuration = 60;
const SWEEP_BUDGET_MS = 40_000;

/**
 * Daily cleanup (vercel.json cron), so demo uploads expire and their files go even while no
 * worker is running. Same job as the worker's housekeeping: expired demo uploads, abandoned
 * upload sessions (multipart aborted), old idempotency keys and counters, storage garbage, then
 * logs past retention.
 *
 * Vercel sends `Authorization: Bearer $CRON_SECRET`; anything else is refused, and logged: a
 * mismatched secret otherwise fails silently every day.
 */
export async function GET(request: Request): Promise<Response> {
  const started = performance.now();
  const requestId = requestIdFor(request);
  const log = serverLogger("cron").child({ requestId });
  const refused = cronAuthError(request, process.env.CRON_SECRET);
  if (refused) {
    log.warn("cleanup cron refused", { status: refused.status });
    logRequest(log, request, refused, started);
    return refused;
  }
  try {
    const response = await cleanup(log);
    logRequest(log, request, response, started);
    return response;
  } catch (error) {
    log.error("cleanup cron failed", { error });
    const failed = Response.json({ error: "cleanup failed" }, { status: 500 });
    logRequest(log, request, failed, started);
    return failed;
  }
}

async function cleanup(log: Logger): Promise<Response> {
  const deps = appDeps();
  // Skipped if a worker already ran it within the last hour.
  const report = await runCleanup(deps.pool, 3600);
  let aborted = 0;
  for (const upload of report.aborts ?? []) {
    try {
      await deps.storage.abortMultipartUpload(upload.key, upload.uploadId);
      aborted += 1;
    } catch {
      // Already gone or never started: nothing left to free.
    }
  }
  const started = Date.now();
  let swept = 0;
  for (;;) {
    const removed = await sweepGarbage(deps.pool, (prefix) => deps.storage.deletePrefix(prefix));
    swept += removed;
    if (removed === 0 || Date.now() - started > SWEEP_BUDGET_MS) break;
  }
  let logsPruned = 0;
  try {
    logsPruned = await pruneLogs(deps.pool);
  } catch (error) {
    // Log retention must never block the cleanup it follows (e.g. before migration 0012).
    log.warn("pruning old logs failed", { error });
  }
  const { aborts: _aborts, ...summary } = report;
  const result = { ...summary, multipartAborted: aborted, garbagePrefixesSwept: swept, logsPruned };
  log.info("cleanup cron ran", result);
  return Response.json(result);
}
