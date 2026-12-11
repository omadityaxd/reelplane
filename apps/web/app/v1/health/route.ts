import { logRequest } from "@/lib/server/api-route.ts";
import { db } from "@/lib/server/db.ts";
import { type Logger, requestIdFor } from "@/lib/server/log.ts";
import { serverLogger } from "@/lib/server/logger.ts";
import { CLIENT_RULE, clientAddress, PostgresRateLimiter } from "@/lib/server/rate-limit.ts";

export const dynamic = "force-dynamic";

/** Liveness + database reachability. No auth, no detail beyond up/down; limited per address. */
export async function GET(request: Request): Promise<Response> {
  const started = performance.now();
  const requestId = requestIdFor(request);
  const log = serverLogger("api").child({ requestId });
  const response = await check(request, log);
  response.headers.set("x-request-id", requestId);
  logRequest(log, request, response, started);
  return response;
}

async function check(request: Request, log: Logger): Promise<Response> {
  try {
    const limit = await new PostgresRateLimiter(db()).hit(
      `health:${clientAddress(request)}`,
      CLIENT_RULE.limit,
      CLIENT_RULE.windowSeconds,
    );
    if (!limit.allowed) return Response.json({ status: "rate_limited" }, { status: 429 });
    return Response.json({ status: "ok" });
  } catch (error) {
    log.error("health check: database unreachable", { error });
    return Response.json({ status: "degraded", database: "unreachable" }, { status: 503 });
  }
}
