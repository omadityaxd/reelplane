import { randomUUID } from "node:crypto";
import type { LogEntry, LogLevel } from "@reelplane/db";

/**
 * Structured JSON logs with correlation ids (see docs/ARCHITECTURE.md, Observability).
 * Every entry goes to each sink: stdout for warnings and errors (Vercel's log view, `next dev`),
 * and in production the Postgres log store for everything (lib/server/log-store.ts).
 */
export interface LogSink {
  write(entry: LogEntry): void;
}

/** Correlation ids get their own indexed columns; anything else lands in `attrs`. */
export interface LogFields {
  requestId?: string | undefined;
  projectId?: string | undefined;
  videoId?: string | undefined;
  jobId?: string | undefined;
  [key: string]: unknown;
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every entry. */
  child(fields: LogFields): Logger;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_STRING = 1000;

/** Errors become plain objects (stacks trimmed); everything else must survive JSON. */
function plain(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack?.slice(0, MAX_STRING) };
  }
  if (typeof value === "string") return value.slice(0, MAX_STRING);
  if (typeof value === "bigint") return value.toString();
  return value;
}

export function toEntry(
  service: string,
  level: LogLevel,
  message: string,
  fields: LogFields = {},
): LogEntry {
  const { requestId, projectId, videoId, jobId, ...rest } = fields;
  const attrs = Object.fromEntries(
    Object.entries(rest)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, plain(value)]),
  );
  return {
    ts: new Date().toISOString(),
    level,
    service,
    message,
    request_id: requestId,
    project_id: projectId,
    video_id: videoId,
    job_id: jobId,
    attrs,
  };
}

/** One JSON line per entry, from `minLevel` up: errors to stderr, the rest to stdout. */
export function stdoutSink(minLevel: LogLevel = "warn"): LogSink {
  return {
    write(entry) {
      if (LEVELS[entry.level] < LEVELS[minLevel]) return;
      const line = JSON.stringify(entry);
      if (entry.level === "error") console.error(line);
      else console.log(line);
    },
  };
}

export function createLogger(
  service: string,
  sinks: readonly LogSink[],
  base: LogFields = {},
): Logger {
  const emit = (level: LogLevel) => (message: string, fields?: LogFields) => {
    const entry = toEntry(service, level, message, { ...base, ...fields });
    for (const sink of sinks) {
      try {
        sink.write(entry);
      } catch {
        // Logging must never break the request it describes.
      }
    }
  };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    child: (fields) => createLogger(service, sinks, { ...base, ...fields }),
  };
}

/** Warnings and errors on stdout only: tests, and any caller without the log store. */
export const consoleLogger: Logger = createLogger("api", [stdoutSink()]);

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;

/**
 * The request's correlation id: the caller's `X-Request-Id` if it looks like one (so a client
 * can trace its own call end to end), otherwise a new UUID. Returned as `X-Request-Id`.
 */
export function requestIdFor(request: Request): string {
  const given = request.headers.get("x-request-id");
  return given && REQUEST_ID.test(given) ? given : randomUUID();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAIN_SEGMENT = /^[a-z0-9._-]{1,40}$/;

export function isUuid(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}

/**
 * The path with ids replaced, so requests group by route: `/v1/videos/:id/likes`. Any other
 * segment that isn't a short plain word (e.g. `creator:<anything>`) becomes `:param`, so
 * user-written text never reaches the route column. The query string is dropped: a publishable
 * key may travel there.
 */
export function routeOf(request: Request): string {
  const { pathname } = new URL(request.url);
  return pathname
    .split("/")
    .map((segment) => {
      if (segment === "") return segment;
      if (UUID.test(segment)) return ":id";
      return PLAIN_SEGMENT.test(segment) ? segment : ":param";
    })
    .join("/");
}

/** info for success and ordinary client errors, warn for 429, error for 5xx. */
export function levelForStatus(status: number): LogLevel {
  if (status >= 500) return "error";
  if (status === 429) return "warn";
  return "info";
}
