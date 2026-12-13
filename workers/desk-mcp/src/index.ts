/**
 * Edge-native SportsDesk MCP server.
 *
 * The tool layer (`lib/sportsdesk_mcp_server.ts`) is pure data + schemas: no
 * filesystem, database, or upstream network access. This Worker serves that
 * same handler at the edge so the MCP endpoint no longer depends on a tunnel,
 * a VPS, or a laptop staying awake.
 *
 * Endpoints (identical shape to `cli/sportsdesk_mcp_cli.ts`):
 *   POST /mcp     StreamableHTTP, stateless, bearer required
 *   GET  /health  unauthenticated liveness
 */

import "./bun_compat.ts";

import {
  SPORTSDESK_MCP_SERVER_NAME,
  SPORTSDESK_MCP_SERVER_VERSION,
  createSportsdeskMcpHttpHandler,
  type SportsdeskMcpHttpHandler,
} from "../../../lib/sportsdesk_mcp_server.ts";

export type Env = {
  readonly SPORTSDESK_ADMIN_TOKEN?: string;
};

let activeEnv: Env | undefined;
let handler: SportsdeskMcpHttpHandler | undefined;

function policyEnvFrom(env: Env): Record<string, string | undefined> {
  const policyEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") policyEnv[key] = value;
  }
  return policyEnv;
}

function handlerFor(env: Env): SportsdeskMcpHttpHandler {
  activeEnv = env;
  if (handler === undefined) {
    handler = createSportsdeskMcpHttpHandler({
      stateless: true,
      enableJsonResponse: false,
      maxSessions: 32,
      requireAuth: true,
      resolveAuthToken: () => activeEnv?.SPORTSDESK_ADMIN_TOKEN,
      policyEnv: policyEnvFrom(env),
      allowedOrigins: [],
    });
  }
  return handler;
}

function healthResponse(): Response {
  return Response.json(
    {
      status: "ok",
      service: `${SPORTSDESK_MCP_SERVER_NAME}-mcp`,
      version: SPORTSDESK_MCP_SERVER_VERSION,
      mode: "stateless",
      authRequired: true,
      activeSessions: handler?.getActiveSessionCount() ?? 0,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/mcp") {
      return handlerFor(env).handleRequest(req);
    }
    if (
      url.pathname === "/health" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      return healthResponse();
    }
    return Response.json(
      { error: "Not Found", pathname: url.pathname },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  },
};
