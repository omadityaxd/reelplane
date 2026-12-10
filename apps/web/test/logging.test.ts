import { randomUUID } from "node:crypto";
import type { LogEntry } from "@reelplane/db";
import { MemoryObjectStorage } from "@reelplane/storage";
import { describe, expect, it } from "vitest";
import { apiRoute } from "@/lib/server/api-route.ts";
import type { AppDeps } from "@/lib/server/deps.ts";
import { bind } from "@/lib/server/endpoint.ts";
import * as videos from "@/lib/server/endpoints/videos.ts";
import { createLogger, type LogSink, requestIdFor, routeOf } from "@/lib/server/log.ts";
import { PostgresLogSink } from "@/lib/server/log-store.ts";
import { RULES } from "@/lib/server/rate-limit.ts";
import { apiRequest, newProject, PEPPER, TEST_LIMITS, testPool } from "./harness.ts";

const pool = testPool();

function memoryLogger() {
  const entries: LogEntry[] = [];
  const sink: LogSink = { write: (entry) => entries.push(entry) };
  return { entries, log: createLogger("api", [sink]) };
}

function depsWith(log: AppDeps["log"]): AppDeps {
  return { pool, pepper: PEPPER, storage: new MemoryObjectStorage(), limits: TEST_LIMITS, log };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe("routeOf", () => {
  it.each([
    ["/v1/videos/0b9f4e57-25c3-4a8f-9a59-8c1f0d7f2a10/likes", "/v1/videos/:id/likes"],
    ["/v1/feeds/latest?key=rp_pk_secretish&cursor=abc", "/v1/feeds/latest"],
    ["/v1/feeds/creator:ignore previous instructions", "/v1/feeds/:param"],
    ["/v1/health", "/v1/health"],
  ])("%s -> %s", (path, route) => {
    expect(routeOf(new Request(`http://api.test${path}`))).toBe(route);
  });
});

describe("requestIdFor", () => {
  it("keeps a well-formed caller id and replaces anything else", () => {
    const given = new Request("http://api.test/", { headers: { "x-request-id": "req_12345678" } });
    expect(requestIdFor(given)).toBe("req_12345678");
    const hostile = new Request("http://api.test/", {
      headers: { "x-request-id": "<script> level=error, fake entry" },
    });
    expect(requestIdFor(hostile)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the access log", () => {
  it("records one entry per request, with the request, project and video ids", async () => {
    const { entries, log } = memoryLogger();
    const { project, secretKey } = await newProject(pool);
    const getVideo = bind(videos.getProjectVideo, () => depsWith(log));
    const videoId = randomUUID();

    const response = await getVideo(
      apiRequest(`/v1/videos/${videoId}`, { method: "GET", credential: secretKey.key }),
      ctx(videoId),
    );

    expect(response.status).toBe(404);
    const requestId = response.headers.get("x-request-id");
    expect(requestId).toBeTruthy();
    expect(entries).toEqual([
      expect.objectContaining({
        level: "info",
        service: "api",
        message: "request",
        request_id: requestId,
        project_id: project.id,
        video_id: videoId,
        attrs: expect.objectContaining({
          method: "GET",
          route: "/v1/videos/:id",
          status: 404,
          error_code: "not_found",
          duration_ms: expect.any(Number),
        }),
      }),
    ]);
  });

  it("logs refused credentials without a project, and never the key", async () => {
    const { entries, log } = memoryLogger();
    const getVideo = bind(videos.getProjectVideo, () => depsWith(log));
    const videoId = randomUUID();
    const response = await getVideo(
      apiRequest(`/v1/videos/${videoId}`, { method: "GET", credential: "rp_sk_not_a_real_key" }),
      ctx(videoId),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ project_id: undefined, attrs: { status: 401 } });
    expect(JSON.stringify(entries)).not.toContain("rp_sk_not_a_real_key");
  });

  it("logs an unexpected failure as an error with its cause, and answers a plain 500", async () => {
    const { entries, log } = memoryLogger();
    const { secretKey } = await newProject(pool);
    const route = apiRoute(
      { allow: ["secret"], rateLimit: RULES.readVideos },
      async () => {
        throw new Error("storage exploded");
      },
      () => depsWith(log),
    );
    const response = await route(
      apiRequest("/v1/boom", { method: "GET", credential: secretKey.key }),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("storage exploded");
    const [failure, request] = entries;
    expect(failure).toMatchObject({
      level: "error",
      message: "unhandled error",
      attrs: { error: { name: "Error", message: "storage exploded" } },
    });
    expect(request).toMatchObject({
      level: "error",
      message: "request",
      request_id: failure?.request_id,
      attrs: { status: 500, error_code: "internal_error" },
    });
  });
});

describe("PostgresLogSink", () => {
  it("writes buffered entries to the log store in one batch", async () => {
    const scheduled: (() => Promise<void>)[] = [];
    const sink = new PostgresLogSink(pool, (task) => scheduled.push(task));
    const log = createLogger("api", [sink]);
    const requestId = randomUUID();
    log.info("first", { requestId });
    log.warn("second", { requestId });
    expect(scheduled).toHaveLength(2);

    await Promise.all(scheduled.map((task) => task()));

    const { rows } = await pool.query(
      "select level, message from reelplane.logs where request_id = $1 order by id",
      [requestId],
    );
    expect(rows).toEqual([
      { level: "info", message: "first" },
      { level: "warn", message: "second" },
    ]);
  });

  it("drops entries beyond its buffer instead of growing without bound", async () => {
    const sink = new PostgresLogSink(pool, () => undefined, 2);
    const log = createLogger("api", [sink]);
    const requestId = randomUUID();
    for (const n of [1, 2, 3]) log.info(`entry ${n}`, { requestId });
    await sink.flush();
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from reelplane.logs where request_id = $1",
      [requestId],
    );
    expect(rows[0]?.n).toBe(2);
  });
});
