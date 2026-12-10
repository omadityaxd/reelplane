import type { Pool } from "./pool.ts";
import { withWorker } from "./tenant.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** One structured log entry, as stored in `reelplane.logs` (migration 0012). */
export interface LogEntry {
  /** ISO 8601. */
  ts: string;
  level: LogLevel;
  /** Lowercase name of the emitting service: `api`, `cron`, `web`, `worker`. */
  service: string;
  message: string;
  request_id?: string | undefined;
  project_id?: string | undefined;
  video_id?: string | undefined;
  job_id?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
}

/** `write_logs` takes at most this many entries per call. */
export const LOG_BATCH_SIZE = 500;

/**
 * Stores entries through `reelplane.write_logs`, which trims oversized fields instead of
 * rejecting them. Returns how many rows were written.
 */
export async function writeLogs(pool: Pool, entries: readonly LogEntry[]): Promise<number> {
  let written = 0;
  for (let start = 0; start < entries.length; start += LOG_BATCH_SIZE) {
    const batch = entries.slice(start, start + LOG_BATCH_SIZE);
    const { rows } = await pool.query<{ written: number }>(
      "select reelplane.write_logs($1::jsonb) as written",
      [JSON.stringify(batch)],
    );
    written += rows[0]?.written ?? 0;
  }
  return written;
}

/** Deletes log entries past retention (7 days, ~200k rows), as the worker role. */
export function pruneLogs(pool: Pool): Promise<number> {
  return withWorker(pool, async (client) => {
    const { rows } = await client.query<{ deleted: number }>(
      "select reelplane.prune_logs() as deleted",
    );
    return rows[0]?.deleted ?? 0;
  });
}
