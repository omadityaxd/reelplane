import { type LogEntry, type Pool, writeLogs } from "@reelplane/db";
import type { LogSink } from "./log.ts";

/** Schedules work after the response is sent: Next's `after()` in production. */
export type Scheduler = (task: () => Promise<void>) => void;

const MAX_BUFFER = 2000;
const ERROR_REPORT_INTERVAL_MS = 60_000;

/**
 * Buffers entries and writes them to `reelplane.logs` in batches, after the response, so a
 * request never waits for its own log line. Concurrent requests share one write: each schedules
 * a flush, and a flush that finds the buffer empty does nothing.
 *
 * If the database can't take the entries (the case an outage investigation cares about most),
 * they are dropped and the failure is reported on stdout, at most once a minute. Warnings and
 * errors also go to stdout on their own sink, so those survive.
 */
export class PostgresLogSink implements LogSink {
  private buffer: LogEntry[] = [];
  private tail: Promise<void> = Promise.resolve();
  private dropped = 0;
  private lastErrorReport = 0;

  constructor(
    private readonly pool: Pool,
    private readonly schedule: Scheduler,
    private readonly maxBuffer = MAX_BUFFER,
  ) {}

  write(entry: LogEntry): void {
    if (this.buffer.length >= this.maxBuffer) {
      this.dropped += 1;
      return;
    }
    this.buffer.push(entry);
    this.schedule(() => this.flush());
  }

  /** Writes everything buffered so far; resolves once it is stored (or given up). */
  flush(): Promise<void> {
    this.tail = this.tail.then(() => this.drain());
    return this.tail;
  }

  private async drain(): Promise<void> {
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      await writeLogs(this.pool, batch);
    } catch (error) {
      this.dropped += batch.length;
      this.report(error);
    }
  }

  private report(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorReport < ERROR_REPORT_INTERVAL_MS) return;
    this.lastErrorReport = now;
    console.error(
      JSON.stringify({
        ts: new Date(now).toISOString(),
        level: "error",
        service: "api",
        message: "log store write failed; entries dropped",
        attrs: { dropped_total: this.dropped, error: String(error).slice(0, 500) },
      }),
    );
  }
}
