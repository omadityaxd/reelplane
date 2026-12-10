import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type LogEntry, type Pool, pruneLogs, withWorker, writeLogs } from "../src/index.ts";
import { insertVideo, newProject, useTestPool } from "./helpers.ts";

const pool = useTestPool();

/** Runs `sql` as `oncall_reader` (SET ROLE: privileges only, not the role's login settings). */
async function asReader<T extends Record<string, unknown>>(
  db: Pool,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query("set local role oncall_reader");
    const { rows } = await client.query<T>(sql, params);
    return rows;
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
}

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    ts: new Date().toISOString(),
    level: "info",
    service: "api",
    message: "request",
    ...overrides,
  };
}

/** How long ago a stored entry's `ts` is, in ms (NaN if there is none). */
function ageMs(row: Record<string, unknown> | undefined): number {
  return Date.now() - new Date(row?.ts as Date).getTime();
}

async function storedLog(requestId: string) {
  const { rows } = await pool.query(
    "select ts, level, service, message, request_id, project_id, video_id, job_id, attrs from reelplane.logs where request_id = $1",
    [requestId],
  );
  return rows;
}

describe("the log store", () => {
  it("stores entries with their correlation ids and attributes", async () => {
    const requestId = randomUUID();
    const ids = { project_id: randomUUID(), video_id: randomUUID(), job_id: randomUUID() };
    const written = await writeLogs(pool, [
      entry({ request_id: requestId, ...ids, attrs: { status: 200, route: "/v1/videos/:id" } }),
    ]);
    expect(written).toBe(1);
    expect(await storedLog(requestId)).toEqual([
      expect.objectContaining({
        level: "info",
        service: "api",
        message: "request",
        ...ids,
        attrs: { status: 200, route: "/v1/videos/:id" },
      }),
    ]);
  });

  it("trims bad fields instead of losing the entry or its batch", async () => {
    const requestId = randomUUID();
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const written = await writeLogs(pool, [
      entry({
        request_id: requestId,
        message: "x".repeat(2000),
        attrs: { blob: "y".repeat(9000) },
      }),
      {
        ...entry({ request_id: `${requestId}-b`, ts: twoDaysAgo }),
        level: "fatal" as LogEntry["level"],
        service: "Bad Service!",
        video_id: "not-a-uuid",
      },
      { ...entry({ request_id: `${requestId}-c` }), ts: "not a time" },
    ]);
    expect(written).toBe(3);

    const [long] = await storedLog(requestId);
    expect(long?.message).toHaveLength(500);
    expect(long?.attrs).toEqual({ truncated: true });

    const [odd] = await storedLog(`${requestId}-b`);
    expect(odd).toMatchObject({ level: "info", service: "unknown", video_id: null });
    expect(ageMs(odd)).toBeLessThan(60_000);

    const [badTime] = await storedLog(`${requestId}-c`);
    expect(ageMs(badTime)).toBeLessThan(60_000);
  });

  it("writes at most 500 entries per call and refuses a non-array", async () => {
    const tag = randomUUID();
    const many = Array.from({ length: 501 }, () => entry({ request_id: tag }));
    const { rows } = await pool.query<{ written: number }>(
      "select reelplane.write_logs($1::jsonb) as written",
      [JSON.stringify(many)],
    );
    expect(rows[0]?.written).toBe(500);
    await expect(pool.query("select reelplane.write_logs('{}'::jsonb)")).rejects.toThrow(
      /expects a JSON array/,
    );
  });

  it("lets the API and worker roles write logs but not read or edit them", async () => {
    await withWorker(pool, (client) =>
      client.query("select reelplane.write_logs($1::jsonb)", [JSON.stringify([entry()])]),
    );
    await expect(
      withWorker(pool, (client) => client.query("select * from reelplane.logs limit 1")),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withWorker(pool, (client) => client.query("delete from reelplane.logs")),
    ).rejects.toThrow(/permission denied/);
  });

  it("prunes entries past retention and beyond the row cap", async () => {
    const old = randomUUID();
    await writeLogs(pool, [entry({ request_id: old })]);
    await pool.query(
      "update reelplane.logs set ts = now() - interval '8 days' where request_id = $1",
      [old],
    );
    const deleted = await pruneLogs(pool);
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(await storedLog(old)).toEqual([]);

    const capped = randomUUID();
    await writeLogs(
      pool,
      Array.from({ length: 5 }, () => entry({ request_id: capped })),
    );
    await pool.query("select reelplane.prune_logs(interval '7 days', 2)");
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from reelplane.logs",
    );
    expect(rows[0]?.n).toBeLessThanOrEqual(2);
  });
});

describe("oncall_reader", () => {
  it("logs in read-only, with a 5 s statement timeout and a connection limit", async () => {
    const { rows } = await pool.query<{ setconfig: string[]; rolconnlimit: number }>(
      `select s.setconfig, r.rolconnlimit
         from pg_roles r join pg_db_role_setting s on s.setrole = r.oid and s.setdatabase = 0
        where r.rolname = 'oncall_reader'`,
    );
    expect(rows[0]?.setconfig).toEqual(
      expect.arrayContaining([
        "default_transaction_read_only=on",
        "statement_timeout=5s",
        "search_path=oncall",
      ]),
    );
    expect(rows[0]?.rolconnlimit).toBe(5);
  });

  it.each([
    "select * from reelplane.videos",
    "select key_hash from reelplane.api_keys",
    "select secret from reelplane.webhook_endpoints",
    "select upload_token_hash from reelplane.videos",
    "select * from reelplane.logs",
  ])("cannot read the reelplane schema: %s", async (sql) => {
    await expect(asReader(pool, sql)).rejects.toThrow(/permission denied/);
  });

  it.each([
    "insert into oncall.logs (ts, level, service, message) values (now(), 'info', 'x', 'y')",
    "update oncall.videos set title = 'x'",
    "delete from oncall.jobs",
    "select reelplane.write_logs('[]'::jsonb)",
    "create table oncall.mine (id int)",
  ])("cannot write anything: %s", async (sql) => {
    await expect(asReader(pool, sql)).rejects.toThrow(/permission denied/);
  });

  it("exposes no secret, token, auth or viewer columns", async () => {
    const rows = await asReader<{ column_name: string }>(
      pool,
      "select column_name from information_schema.columns where table_schema = 'oncall'",
    );
    const columns = rows.map((row) => row.column_name);
    expect(columns.length).toBeGreaterThan(50);
    for (const forbidden of [
      "key_hash",
      "secret",
      "upload_token_hash",
      "upload_id",
      "owner_id",
      "session_id",
      "viewer_id",
      "reporter",
      "user_id",
      "payload",
      "last_response",
      "url",
      "original_filename",
      "creator_id",
    ]) {
      expect(columns).not.toContain(forbidden);
    }
  });

  it("reads across projects: videos, jobs, events and logs", async () => {
    const { project } = await newProject(pool);
    const videoId = await insertVideo(pool, project.id);
    await writeLogs(pool, [entry({ video_id: videoId, message: "processing job" })]);

    const videos = await asReader(pool, "select id, status from oncall.videos where id = $1", [
      videoId,
    ]);
    expect(videos).toEqual([{ id: videoId, status: "uploading" }]);
    const events = await asReader(
      pool,
      "select type from oncall.video_events where video_id = $1",
      [videoId],
    );
    expect(events).toEqual([{ type: "video.created" }]);
    const logs = await asReader(pool, "select message from oncall.logs where video_id = $1", [
      videoId,
    ]);
    expect(logs).toEqual([{ message: "processing job" }]);
  });

  it("sees webhook hosts, never URLs with credentials", async () => {
    const { project } = await newProject(pool);
    const { rows } = await pool.query<{ id: string }>(
      `insert into reelplane.webhook_endpoints (project_id, url, secret)
       values ($1, 'https://user:pass@hooks.example.com:8443/in?token=abc', 'whsec_x') returning id`,
      [project.id],
    );
    const hosts = await asReader(pool, "select host from oncall.webhook_endpoints where id = $1", [
      rows[0]?.id,
    ]);
    expect(hosts).toEqual([{ host: "hooks.example.com" }]);
  });

  it("reads health, connections and every metric view", async () => {
    const [health] = await asReader(pool, "select * from oncall.health_now");
    expect(health).toHaveProperty("jobs_queued");
    expect(health).toHaveProperty("worker_seen_age_s");

    const connections = await asReader<{ connections: string; max_connections: number }>(
      pool,
      "select * from oncall.connections",
    );
    expect(connections.length).toBeGreaterThan(0);
    expect(connections[0]?.max_connections).toBeGreaterThan(0);

    for (const view of ["metrics_uploads_5m", "metrics_jobs_5m", "metrics_playback_5m"]) {
      const rows = await asReader(pool, `select * from oncall.${view}`);
      // 24 hours of 5-minute windows, quiet ones included.
      expect(rows.length).toBeGreaterThanOrEqual(288);
    }
    await expect(asReader(pool, "select * from oncall.metrics_requests_5m")).resolves.toBeDefined();
  });

  it("counts uploads, playback and requests in the current window", async () => {
    const { project } = await newProject(pool);
    const videoId = await insertVideo(pool, project.id);
    await pool.query(
      `insert into reelplane.playback_events (project_id, video_id, session_id, type, value_ms)
       values ($1, $2, 's1', 'ttff', 300), ($1, $2, 's1', 'ttff', 500), ($1, $2, 's1', 'rebuffer', 120)`,
      [project.id, videoId],
    );
    const route = `/test/${randomUUID()}`;
    const ts = new Date().toISOString();
    await writeLogs(pool, [
      entry({ ts, attrs: { route, status: 200, duration_ms: 10 } }),
      entry({ ts, attrs: { route, status: 503, duration_ms: 30 } }),
      entry({ ts, attrs: { route, status: 429, duration_ms: 2 } }),
    ]);
    // Sum the last two windows, in case a 5-minute boundary passed mid-test.
    const recent = "where bucket >= now() - interval '10 minutes'";

    const [uploads] = await asReader<{ uploads_started: string }>(
      pool,
      `select sum(uploads_started) as uploads_started from oncall.metrics_uploads_5m ${recent}`,
    );
    expect(Number(uploads?.uploads_started)).toBeGreaterThanOrEqual(1);

    const [playback] = await asReader<{ views: string; rebuffers: string }>(
      pool,
      `select sum(views) as views, sum(rebuffers) as rebuffers from oncall.metrics_playback_5m ${recent}`,
    );
    expect(Number(playback?.views)).toBeGreaterThanOrEqual(2);
    expect(Number(playback?.rebuffers)).toBeGreaterThanOrEqual(1);

    const requests = await asReader<Record<string, string>>(
      pool,
      "select requests, status_4xx, status_429, status_5xx from oncall.metrics_requests_5m where route = $1",
      [route],
    );
    expect(requests.map((row) => Object.values(row).map(Number))).toEqual([[3, 1, 1, 1]]);
  });
});
